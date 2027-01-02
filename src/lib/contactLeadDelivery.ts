import type { SupabaseClient } from "@supabase/supabase-js";
import {
  parseStoredQualification,
  qualifyLead,
  type Qualification,
  type QualificationInput,
} from "./leadQualification";
import {
  sendContactLeadDiscord,
  sendContactLeadEmail,
  sendContactLeadNotifications,
  type ContactLeadChannel,
  type NotificationResult,
} from "./notifications";
import { errorSummary, SafeOperationError, safeOperationError } from "./safeError";
import { createAdminSupabaseClient } from "./supabase";
import { withTimeout } from "./withTimeout";

/**
 * Qualifies a stored contact-form Lead and notifies Kyle, keeping each
 * channel's state in contact_lead_deliveries
 * (20270102195000_contact_lead_deliveries.sql). /api/contact runs the first
 * attempt after it answers; /api/cron/lead-delivery retries what is left.
 */

/** The first attempt plus four daily retries. */
export const MAX_DELIVERY_ATTEMPTS = 5;
export const SWEEP_BATCH_SIZE = 25;
/** Longer than one attempt can take, so a live attempt keeps its claim. */
const LEASE_SECONDS = 600;
/** Also keeps one sweep from claiming the same Lead twice. */
const RETRY_SECONDS = 600;
const DB_TIMEOUT_MS = 5_000;
/** How long the contact form may ask for its Lead's tier. */
const TIER_LOOKUP_WINDOW_MS = 10 * 60 * 1000;

const CHANNELS: ContactLeadChannel[] = ["email", "discord"];

type ChannelStatus = "pending" | NotificationResult["status"];
type DeliveryStatus = "pending" | "done" | "exhausted";
type Tier = Qualification["score_tier"];

interface DeliveryRow {
  id: string;
  lead_id: string;
  attempts: number;
  qualification_done: boolean;
  qualification: unknown;
  email_status: ChannelStatus;
  discord_status: ChannelStatus;
}

type DbResult = { data: unknown; error: unknown };

async function query(
  operation: string,
  build: (signal: AbortSignal) => PromiseLike<DbResult>,
): Promise<unknown> {
  const { data, error } = await withTimeout(DB_TIMEOUT_MS, build);
  if (error) throw safeOperationError(operation, error);
  return data;
}

function rpc(db: SupabaseClient, name: string, args: Record<string, unknown>) {
  return query(name, (signal) =>
    db.rpc(name, { ...args, p_now: new Date().toISOString() }).abortSignal(signal),
  );
}

function idempotencyKey(leadId: string) {
  return `contact-lead/${leadId}`;
}

/**
 * Stores the Lead and queues its delivery. Returns the delivery id, or null
 * when either write failed and the caller must deliver before answering.
 * `leadId` is set when only the delivery could not be queued.
 */
export async function storeContactLead(
  lead: QualificationInput,
  meta: { ipAddress: string; userAgent: string | null },
): Promise<{ leadId: string | null; deliveryId: string | null }> {
  let leadId: string | null = null;
  try {
    const db = createAdminSupabaseClient();
    const stored = (await query(
      "store contact lead",
      (signal) =>
      db
        .from("contact_leads")
        .insert({ ...lead, ip_address: meta.ipAddress, user_agent: meta.userAgent })
        .select("id")
        .abortSignal(signal)
        .single(),
    )) as { id?: string | number } | null;
    if (stored?.id === undefined || stored.id === null) {
      throw new SafeOperationError("store contact lead");
    }
    leadId = String(stored.id);

    const queued = (await query(
      "queue contact lead delivery",
      (signal) =>
      db
        .from("contact_lead_deliveries")
        .insert({ lead_id: leadId, next_attempt_at: new Date().toISOString() })
        .select("id")
        .abortSignal(signal)
        .single(),
    )) as { id?: string } | null;
    if (!queued?.id) throw new SafeOperationError("queue contact lead delivery");
    return { leadId, deliveryId: queued.id };
  } catch (error) {
    console.error("[lead-delivery] could not store the lead:", errorSummary(error));
    return { leadId, deliveryId: null };
  }
}

/** Best effort: the delivery row holds the copy retries use. */
async function saveQualificationOnLead(
  db: SupabaseClient,
  leadId: string,
  qualification: Qualification,
) {
  try {
    await query(
      "save lead qualification",
      (signal) =>
      db
        .from("contact_leads")
        .update({
          qualified_at: new Date().toISOString(),
          intent: qualification.intent,
          project_type: qualification.project_type,
          project_fit_score: qualification.project_fit_score,
          budget_signal: qualification.budget_signal,
          timeline: qualification.timeline,
          seriousness_score: qualification.seriousness_score,
          overall_score: qualification.overall_score,
          score_tier: qualification.score_tier,
          reasoning: qualification.reasoning,
          recommended_action: qualification.recommended_action,
          qualification_raw: qualification,
        })
        .eq("id", leadId)
        .abortSignal(signal),
    );
  } catch (error) {
    console.error("[lead-delivery] could not save qualification:", errorSummary(error));
  }
}

/**
 * Delivers a Lead that could not be stored or queued, with no retry behind
 * it. `delivered` is true when at least one channel reached Kyle.
 */
export async function deliverContactLeadNow(
  lead: QualificationInput,
  leadId: string | null,
): Promise<{ delivered: boolean; qualification: Qualification | null }> {
  const qualification = await qualifyLead(lead);
  if (qualification && leadId) {
    await saveQualificationOnLead(createAdminSupabaseClient(), leadId, qualification);
  }
  const results = await sendContactLeadNotifications(
    { ...lead, qualification },
    leadId ? { idempotencyKey: idempotencyKey(leadId) } : {},
  );
  const delivered = CHANNELS.some((channel) => results[channel].status === "sent");
  if (!delivered) console.error("[lead-delivery] unstored lead reached no channel");
  return { delivered, qualification };
}

async function claim(db: SupabaseClient, deliveryId: string | null): Promise<DeliveryRow | null> {
  const rows = (await rpc(db, "claim_contact_lead_delivery", {
    p_delivery_id: deliveryId,
    p_max_attempts: MAX_DELIVERY_ATTEMPTS,
    p_lease_seconds: LEASE_SECONDS,
  })) as DeliveryRow[] | null;
  return rows?.[0] ?? null;
}

function isOpen(status: ChannelStatus) {
  return status === "pending" || status === "failed";
}

async function loadLead(db: SupabaseClient, leadId: string): Promise<QualificationInput> {
  const lead = (await query(
    "load contact lead",
    (signal) =>
    db.from("contact_leads").select("name, email, subject, message").eq("id", leadId).abortSignal(signal).maybeSingle(),
  )) as QualificationInput | null;
  if (!lead) throw new SafeOperationError("load contact lead", "NOT_FOUND");
  return { name: lead.name, email: lead.email, subject: lead.subject, message: lead.message };
}

async function deliverChannel(
  db: SupabaseClient,
  row: DeliveryRow,
  channel: ContactLeadChannel,
  data: QualificationInput & { qualification: Qualification | null },
) {
  let result =
    channel === "email"
      ? await sendContactLeadEmail(data, { idempotencyKey: idempotencyKey(row.lead_id) })
      : await sendContactLeadDiscord(data);
  // A channel that failed before was configured then. Losing its
  // configuration must not quietly close the delivery.
  if (result.status === "not_configured" && row[`${channel}_status`] === "failed") {
    result = { status: "failed", error: "not_configured" };
  }
  row[`${channel}_status`] = result.status;
  const recorded = await rpc(db, "record_contact_lead_channel", {
    p_delivery_id: row.id,
    p_attempt: row.attempts,
    p_channel: channel,
    p_status: result.status,
    p_error: result.status === "failed" ? result.error : null,
  });
  if (recorded !== true) throw new SafeOperationError("record_contact_lead_channel", "CLAIM_LOST");
}

async function sendClaimed(db: SupabaseClient, row: DeliveryRow, known?: QualificationInput) {
  const open = CHANNELS.filter((channel) => isOpen(row[`${channel}_status`]));
  if (open.length === 0) return;
  const lead = known ?? (await loadLead(db, row.lead_id));

  let qualification = parseStoredQualification(row.qualification);
  if (!row.qualification_done) {
    qualification = await qualifyLead(lead);
    // Saved before any send, so a retry repeats the same email.
    const saved = await rpc(db, "save_contact_lead_qualification", {
      p_delivery_id: row.id,
      p_attempt: row.attempts,
      p_qualification: qualification,
    });
    if (saved !== true) {
      throw new SafeOperationError("save_contact_lead_qualification", "CLAIM_LOST");
    }
    if (qualification) await saveQualificationOnLead(db, row.lead_id, qualification);
  }

  const settled = await Promise.allSettled(
    open.map((channel) => deliverChannel(db, row, channel, { ...lead, qualification })),
  );
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  if (row.email_status === "not_configured" && row.discord_status === "not_configured") {
    console.error("[lead-delivery] no channel is configured", { deliveryId: row.id });
  }
}

/** Runs one claimed attempt and releases the claim. */
async function runClaimed(
  db: SupabaseClient,
  row: DeliveryRow,
  known?: QualificationInput,
): Promise<{ status: DeliveryStatus; errored: boolean }> {
  let errored = false;
  try {
    await sendClaimed(db, row, known);
  } catch (error) {
    errored = true;
    console.error("[lead-delivery] attempt failed", { deliveryId: row.id, ...errorSummary(error) });
  }
  const status = (await rpc(db, "finish_contact_lead_delivery", {
    p_delivery_id: row.id,
    p_attempt: row.attempts,
    p_max_attempts: MAX_DELIVERY_ATTEMPTS,
    p_retry_seconds: RETRY_SECONDS,
  })) as DeliveryStatus | null;
  if (!status) throw new SafeOperationError("finish_contact_lead_delivery", "CLAIM_LOST");
  if (status === "exhausted") {
    console.error("[lead-delivery] gave up after the last attempt", {
      deliveryId: row.id,
      email: row.email_status,
      discord: row.discord_status,
    });
  }
  return { status, errored };
}

/** The first attempt, run after /api/contact answers. Never throws. */
export async function deliverStoredContactLead(
  deliveryId: string,
  lead: QualificationInput,
): Promise<void> {
  try {
    const db = createAdminSupabaseClient();
    const row = await claim(db, deliveryId);
    if (row) await runClaimed(db, row, lead);
  } catch (error) {
    // The row stays pending; the cron picks it up.
    console.error("[lead-delivery] background delivery failed", {
      deliveryId,
      ...errorSummary(error),
    });
  }
}

export interface ContactLeadSweepResult {
  attempted: number;
  done: number;
  retrying: number;
  exhausted: number;
  errors: number;
}

/** Retries due deliveries one at a time, up to a batch and a deadline. */
export async function sweepContactLeadDeliveries({
  deadline,
  limit = SWEEP_BATCH_SIZE,
}: {
  deadline: number;
  limit?: number;
}): Promise<ContactLeadSweepResult> {
  const db = createAdminSupabaseClient();
  const result = { attempted: 0, done: 0, retrying: 0, exhausted: 0, errors: 0 };
  while (result.attempted < limit && Date.now() < deadline) {
    const row = await claim(db, null);
    if (!row) break;
    result.attempted += 1;
    try {
      const { status, errored } = await runClaimed(db, row);
      if (errored) result.errors += 1;
      if (status === "pending") result.retrying += 1;
      else result[status] += 1;
    } catch (error) {
      // The claim runs out with its lease.
      result.errors += 1;
      console.error("[lead-delivery] could not finish attempt", {
        deliveryId: row.id,
        ...errorSummary(error),
      });
    }
  }
  return result;
}

/**
 * The tier of a Lead stored in the last few minutes, for the contact form's
 * success panel. Null while qualification is still running.
 */
export async function getContactLeadTier(deliveryId: string): Promise<Tier | null> {
  const row = (await query(
    "load contact lead tier",
    (signal) =>
    createAdminSupabaseClient()
      .from("contact_lead_deliveries")
      .select("qualification_done, qualification")
      .eq("id", deliveryId)
      .gte("created_at", new Date(Date.now() - TIER_LOOKUP_WINDOW_MS).toISOString())
      .abortSignal(signal)
      .maybeSingle(),
  )) as Pick<DeliveryRow, "qualification_done" | "qualification"> | null;
  if (!row) return "medium";
  if (!row.qualification_done) return null;
  return parseStoredQualification(row.qualification)?.score_tier ?? "medium";
}
