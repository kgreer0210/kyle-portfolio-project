/**
 * Production adapters for the ticket desk's ports: Supabase (service role),
 * Resend, Twilio (SMS, disabled by default), Notion, the OpenRouter triage,
 * and the system clock. Server-only: never import this from client components.
 */
import { getAdminNotificationEmails, getSiteUrl } from "@/lib/crm";
import {
  listOrganizationMemberEmails,
  sendTicketDoneEmail,
  sendTicketReplyEmail,
} from "@/lib/crm-notifications";
import { createNotionTasks, getNotionConfig } from "@/lib/notionTasks";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { uploadTicketAttachments } from "@/lib/ticket-attachments";
import { createTicketDesk } from "@/lib/ticketDesk/desk";
import type {
  Clock,
  DeskMessage,
  DeskTicket,
  Mailer,
  NotionTaskStatus,
  RelayAlert,
  TextContact,
  TicketNotionTask,
  TicketPatch,
  TicketStore,
  Triage,
  UnmatchedText,
  UnmatchedTextOutcome,
  UnmatchedTextPatch,
} from "@/lib/ticketDesk/ports";
import { triageTicket } from "@/lib/ticketTriage";
import { createTwilioSmsGateway, getTwilioConfig } from "@/lib/twilio";
import type {
  BillingType,
  TicketCategory,
  TicketChannel,
  TicketMessageVisibility,
  TicketPriority,
  TicketStatus,
  TicketType,
} from "@/types/crm";

type AdminSupabase = ReturnType<typeof createAdminSupabaseClient>;

const ticketColumns =
  "id, number, organization_id, created_by, type, channel, status, priority, category, title, description, done_at, last_activity_at, ai_triaged_at, created_at, organizations(name)";

const messageColumns =
  "id, ticket_id, organization_id, author_id, visibility, channel, body, is_system, external_message_id, created_at";

function toDeskTicket(row: Record<string, unknown>): DeskTicket {
  return {
    id: row.id as string,
    number: row.number as number,
    organizationId: row.organization_id as string,
    organizationName:
      (row.organizations as { name?: string | null } | null)?.name || "Unknown organization",
    createdBy: (row.created_by as string | null) ?? null,
    type: row.type as TicketType,
    channel: row.channel as TicketChannel,
    status: row.status as TicketStatus,
    priority: row.priority as TicketPriority,
    category: (row.category as TicketCategory | null) ?? null,
    title: row.title as string,
    description: row.description as string,
    doneAt: (row.done_at as string | null) ?? null,
    lastActivityAt: row.last_activity_at as string,
    aiTriagedAt: (row.ai_triaged_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

function toDeskMessage(row: Record<string, unknown>): DeskMessage {
  return {
    id: row.id as string,
    ticketId: row.ticket_id as string,
    organizationId: row.organization_id as string,
    authorId: (row.author_id as string | null) ?? null,
    visibility: row.visibility as TicketMessageVisibility,
    channel: row.channel as TicketChannel,
    body: row.body as string,
    isSystem: Boolean(row.is_system),
    externalMessageId: (row.external_message_id as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

function toTicketRow(patch: TicketPatch) {
  const row: Record<string, unknown> = {};
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.priority !== undefined) row.priority = patch.priority;
  if (patch.category !== undefined) row.category = patch.category;
  if (patch.doneAt !== undefined) row.done_at = patch.doneAt;
  if (patch.lastActivityAt !== undefined) row.last_activity_at = patch.lastActivityAt;
  if (patch.aiTriagedAt !== undefined) row.ai_triaged_at = patch.aiTriagedAt;
  return row;
}

export function createSupabaseTicketStore(supabase: AdminSupabase): TicketStore {
  return {
    async createTicket(input) {
      const { data, error } = await supabase
        .from("tickets")
        .insert({
          organization_id: input.organizationId,
          created_by: input.createdBy,
          type: input.type,
          channel: input.channel,
          status: "open",
          priority: input.priority,
          category: input.category,
          title: input.title,
          description: input.description,
          last_activity_at: input.createdAt,
        })
        .select(ticketColumns)
        .single();
      if (error || !data) {
        throw error || new Error("Unable to create the ticket.");
      }
      return toDeskTicket(data);
    },

    async getTicket(ticketId) {
      const { data, error } = await supabase
        .from("tickets")
        .select(ticketColumns)
        .eq("id", ticketId)
        .maybeSingle();
      if (error) throw error;
      return data ? toDeskTicket(data) : null;
    },

    async addMessage(input) {
      const { data, error } = await supabase
        .from("ticket_messages")
        .insert({
          ticket_id: input.ticketId,
          organization_id: input.organizationId,
          author_id: input.authorId,
          visibility: input.visibility,
          channel: input.channel,
          body: input.body,
          is_system: input.isSystem,
          external_message_id: input.externalMessageId ?? null,
        })
        .select(messageColumns)
        .single();

      if (error || !data) {
        // Unique violation on external_message_id: already posted.
        if (error?.code === "23505" && input.externalMessageId) {
          const { data: existing } = await supabase
            .from("ticket_messages")
            .select(messageColumns)
            .eq("external_message_id", input.externalMessageId)
            .maybeSingle();
          if (existing) {
            return { message: toDeskMessage(existing), duplicate: true };
          }
        }
        throw error || new Error("Unable to save the message.");
      }
      return { message: toDeskMessage(data), duplicate: false };
    },

    async attachFiles(input) {
      await uploadTicketAttachments(input);
    },

    async updateTicket(ticketId, patch, options) {
      let query = supabase.from("tickets").update(toTicketRow(patch)).eq("id", ticketId);
      if (options?.expectedStatus) {
        query = query.eq("status", options.expectedStatus);
      }
      const { data, error } = await query.select("id").maybeSingle();
      if (error) throw error;
      return Boolean(data);
    },

    listOrganizationMemberEmails(organizationId) {
      return listOrganizationMemberEmails(organizationId);
    },

    async findContactByPhone(phoneE164): Promise<TextContact | null> {
      const { data, error } = await supabase
        .from("contact_phone_numbers")
        .select("organization_id, contact_name, phone_e164, organizations(name, billing_type)")
        .eq("phone_e164", phoneE164)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const organization = data.organizations as unknown as {
        name?: string | null;
        billing_type?: string | null;
      } | null;
      return {
        organizationId: data.organization_id as string,
        organizationName: organization?.name || "Unknown organization",
        billingType: (organization?.billing_type as BillingType | null) ?? null,
        contactName: data.contact_name as string,
        phoneE164: data.phone_e164 as string,
      };
    },

    async findLatestTicket(organizationId) {
      const { data, error } = await supabase
        .from("tickets")
        .select(ticketColumns)
        .eq("organization_id", organizationId)
        .order("last_activity_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data ? toDeskTicket(data) : null;
    },

    async claimInboundText(claim) {
      const { error } = await supabase.from("inbound_texts").insert({
        provider_message_id: claim.providerMessageId,
        from_number: claim.fromNumber,
        received_at: claim.receivedAt,
      });
      if (!error) return true;
      // Unique violation on provider_message_id: a retried webhook.
      if (error.code === "23505") return false;
      throw error;
    },

    async linkInboundText(providerMessageId, ticketId) {
      const { error } = await supabase
        .from("inbound_texts")
        .update({ ticket_id: ticketId })
        .eq("provider_message_id", providerMessageId);
      if (error) throw error;
    },

    async releaseInboundText(providerMessageId) {
      const { error } = await supabase
        .from("inbound_texts")
        .delete()
        .eq("provider_message_id", providerMessageId);
      if (error) throw error;
    },

    async findTextNumberForTicket(ticketId) {
      const { data, error } = await supabase
        .from("inbound_texts")
        .select("from_number")
        .eq("ticket_id", ticketId)
        .order("received_at", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return (data?.from_number as string | undefined) ?? null;
    },

    async isTextingDisabled(phoneE164) {
      const { data, error } = await supabase
        .from("contact_phone_numbers")
        .select("texting_enabled")
        .eq("phone_e164", phoneE164)
        .maybeSingle();
      if (error) throw error;
      return data?.texting_enabled === false;
    },

    async isTextOptedOut(phoneE164) {
      // The one consent and opt-out record (`sms_consents`, #175) decides.
      const { data, error } = await supabase.rpc("sms_is_opted_out", {
        p_phone_e164: phoneE164,
      });
      if (error) throw error;
      return data === true;
    },

    async recordTextKeywordConsent(event) {
      // Append-only: a later START or STOP is a new row, never an update.
      const { error } = await supabase.from("sms_consents").insert({
        phone_e164: event.phoneE164,
        consent: event.consent,
        method: "sms_keyword",
        keyword: event.keyword,
        occurred_at: event.occurredAt,
      });
      if (error) throw error;
    },

    async claimWelcomeText(phoneE164, at) {
      const { error } = await supabase
        .from("contact_phone_welcome_texts")
        .insert({ phone_e164: phoneE164, sent_at: at });
      if (!error) return true;
      // Unique violation: this number already got its welcome text.
      if (error.code === "23505") return false;
      throw error;
    },

    async releaseWelcomeText(phoneE164) {
      const { error } = await supabase
        .from("contact_phone_welcome_texts")
        .delete()
        .eq("phone_e164", phoneE164);
      if (error) throw error;
    },

    async getOrganizationNotionClient(organizationId) {
      const { data, error } = await supabase
        .from("organization_notion_links")
        .select("notion_client_page_id")
        .eq("organization_id", organizationId)
        .maybeSingle();
      if (error) throw error;
      return (data?.notion_client_page_id as string | undefined) ?? null;
    },

    async getTicketNotionTask(ticketId) {
      const { data, error } = await supabase
        .from("ticket_notion_tasks")
        .select("ticket_id, notion_task_id, notion_status")
        .eq("ticket_id", ticketId)
        .maybeSingle();
      if (error) throw error;
      return data ? toTicketNotionTask(data) : null;
    },

    async saveTicketNotionTask(input) {
      const { error } = await supabase.from("ticket_notion_tasks").insert({
        ticket_id: input.ticketId,
        organization_id: input.organizationId,
        notion_task_id: input.taskId,
        notion_status: input.status,
      });
      if (error) throw error;
    },

    async recordRelayAlert(alert) {
      const { error } = await supabase.from("relay_alerts").insert({
        ticket_id: alert.ticketId,
        unmatched_text_id: alert.unmatchedTextId ?? null,
        message_id: alert.messageId,
        body: alert.body,
        sent_at: alert.sentAt,
        provider_message_id: alert.providerMessageId,
      });
      if (error) throw error;
    },

    async findLatestRelayAlert({ since, ticketId }): Promise<RelayAlert | null> {
      let query = supabase
        .from("relay_alerts")
        .select("ticket_id, unmatched_text_id, message_id, body, sent_at, provider_message_id")
        .gte("sent_at", since);
      if (ticketId !== undefined) query = query.eq("ticket_id", ticketId);
      const { data, error } = await query
        .order("sent_at", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return {
        ticketId: (data.ticket_id as string | null) ?? null,
        ...(data.unmatched_text_id ? { unmatchedTextId: data.unmatched_text_id as string } : {}),
        messageId: (data.message_id as string | null) ?? null,
        body: data.body as string,
        sentAt: data.sent_at as string,
        providerMessageId: (data.provider_message_id as string | null) ?? null,
      };
    },

    async findTicketByNumber(number) {
      const { data, error } = await supabase
        .from("tickets")
        .select(ticketColumns)
        .eq("number", number)
        .maybeSingle();
      if (error) throw error;
      return data ? toDeskTicket(data) : null;
    },

    async findAdminAuthor() {
      const { data, error } = await supabase
        .from("profiles")
        .select("id, email")
        .eq("role", "admin")
        .order("created_at", { ascending: true })
        .limit(20);
      if (error) throw error;
      const admins = (data ?? []) as Array<{ id: string; email: string }>;
      const kyleEmails = getAdminNotificationEmails();
      const admin =
        admins.find((profile) => kyleEmails.includes(profile.email.toLowerCase())) ?? admins[0];
      return admin ? { id: admin.id, email: admin.email } : null;
    },

    async findLatestJoinedText(ticketId) {
      const [message, inbound] = await Promise.all([
        supabase
          .from("ticket_messages")
          .select("id, body")
          .eq("ticket_id", ticketId)
          .eq("channel", "text")
          .eq("visibility", "public")
          .eq("is_system", false)
          .is("author_id", null)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase
          .from("inbound_texts")
          .select("provider_message_id, from_number")
          .eq("ticket_id", ticketId)
          .order("received_at", { ascending: false })
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      if (message.error) throw message.error;
      if (inbound.error) throw inbound.error;
      if (!message.data || !inbound.data) return null;
      return {
        messageId: message.data.id as string,
        body: message.data.body as string,
        providerMessageId: inbound.data.provider_message_id as string,
        fromNumber: inbound.data.from_number as string,
      };
    },

    async claimRelayReply(claim) {
      const { error } = await supabase.from("relay_replies").insert({
        provider_message_id: claim.providerMessageId,
        body: claim.body,
        received_at: claim.receivedAt,
      });
      if (!error) return true;
      // Unique violation on provider_message_id: a retried webhook.
      if (error.code === "23505") return false;
      throw error;
    },

    async finishRelayReply(providerMessageId, outcome) {
      const { error } = await supabase
        .from("relay_replies")
        .update({
          outcome: outcome.outcome,
          reason: outcome.reason,
          ticket_id: outcome.ticketId,
          message_id: outcome.messageId,
          unmatched_text_id: outcome.unmatchedTextId ?? null,
        })
        .eq("provider_message_id", providerMessageId);
      if (error) throw error;
    },

    async releaseRelayReply(providerMessageId) {
      const { error } = await supabase
        .from("relay_replies")
        .delete()
        .eq("provider_message_id", providerMessageId);
      if (error) throw error;
    },

    async recordUnmatchedText(input) {
      const { data, error } = await supabase
        .from("unmatched_texts")
        .insert({
          provider_message_id: input.providerMessageId,
          from_number: input.fromNumber,
          body: input.body,
          received_at: input.receivedAt,
        })
        .select(unmatchedTextColumns)
        .single();
      if (error || !data) throw error || new Error("Unable to record the Unmatched text.");
      return toUnmatchedText(data);
    },

    async getUnmatchedText(id) {
      const { data, error } = await supabase
        .from("unmatched_texts")
        .select(unmatchedTextColumns)
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      return data ? toUnmatchedText(data) : null;
    },

    async listPendingUnmatchedTexts(fromNumber) {
      const { data, error } = await supabase
        .from("unmatched_texts")
        .select(unmatchedTextColumns)
        .eq("from_number", fromNumber)
        .eq("outcome", "pending")
        .order("received_at", { ascending: true });
      if (error) throw error;
      return (data ?? []).map(toUnmatchedText);
    },

    async updateUnmatchedText(id, patch, { expectedOutcome }) {
      const { data, error } = await supabase
        .from("unmatched_texts")
        .update(toUnmatchedTextRow(patch))
        .eq("id", id)
        .eq("outcome", expectedOutcome)
        .select("id")
        .maybeSingle();
      if (error) throw error;
      return Boolean(data);
    },

    async saveContactPhone(input) {
      const { error } = await supabase.from("contact_phone_numbers").insert({
        organization_id: input.organizationId,
        contact_name: input.contactName,
        phone_e164: input.phoneE164,
      });
      if (!error) return true;
      // Unique violation: the number is already saved to a client.
      if (error.code === "23505") return false;
      throw error;
    },

    async setTicketNotionTaskStatus(ticketId, status, options) {
      let query = supabase
        .from("ticket_notion_tasks")
        .update({ notion_status: status })
        .eq("ticket_id", ticketId);
      if (options?.expectedStatus) {
        query = query.eq("notion_status", options.expectedStatus);
      }
      const { data, error } = await query.select("ticket_id").maybeSingle();
      if (error) throw error;
      return Boolean(data);
    },

    async listNotionTasksForUnfinishedTickets() {
      const { data, error } = await supabase
        .from("ticket_notion_tasks")
        .select("ticket_id, notion_task_id, notion_status, tickets!inner(status)")
        .neq("tickets.status", "done");
      if (error) throw error;
      return (data ?? []).map(toTicketNotionTask);
    },
  };
}

const unmatchedTextColumns =
  "id, provider_message_id, from_number, body, received_at, outcome, organization_id, ticket_id, resolved_at";

function toUnmatchedText(row: Record<string, unknown>): UnmatchedText {
  return {
    id: row.id as string,
    providerMessageId: row.provider_message_id as string,
    fromNumber: row.from_number as string,
    body: row.body as string,
    receivedAt: row.received_at as string,
    outcome: row.outcome as UnmatchedTextOutcome,
    organizationId: (row.organization_id as string | null) ?? null,
    ticketId: (row.ticket_id as string | null) ?? null,
    resolvedAt: (row.resolved_at as string | null) ?? null,
  };
}

function toUnmatchedTextRow(patch: UnmatchedTextPatch) {
  const row: Record<string, unknown> = {};
  if (patch.outcome !== undefined) row.outcome = patch.outcome;
  if (patch.organizationId !== undefined) row.organization_id = patch.organizationId;
  if (patch.ticketId !== undefined) row.ticket_id = patch.ticketId;
  if (patch.resolvedAt !== undefined) row.resolved_at = patch.resolvedAt;
  return row;
}

function toTicketNotionTask(row: Record<string, unknown>): TicketNotionTask {
  return {
    ticketId: row.ticket_id as string,
    taskId: row.notion_task_id as string,
    status: row.notion_status as NotionTaskStatus,
  };
}

export const resendMailer: Mailer = {
  async send(email) {
    const { ticket } = email;
    if (email.kind === "reply") {
      await sendTicketReplyEmail({
        to: email.to,
        ticketId: ticket.id,
        title: ticket.title,
        body: email.body,
      });
      return;
    }
    await sendTicketDoneEmail({ to: email.to, ticketId: ticket.id, title: ticket.title });
  },
};

/** The OpenRouter triage. No scope is known since Projects were retired. */
export function createOpenRouterTriage(): Triage {
  return {
    async analyze({ ticket, billingType, attachmentNames }) {
      const triage = await triageTicket({
        type: ticket.type,
        title: ticket.title,
        description: ticket.description,
        clientPriority: ticket.priority,
        clientCategory: ticket.category,
        organizationName: ticket.organizationName,
        billingType,
        attachmentNames,
      });
      return triage ? { triage, hasScope: false } : null;
    },
  };
}

export const systemClock: Clock = { now: () => new Date() };

/** The desk wired to production adapters. Create one per request. */
export function createProductionTicketDesk() {
  const supabase = createAdminSupabaseClient();
  const twilio = getTwilioConfig();
  return createTicketDesk({
    store: createSupabaseTicketStore(supabase),
    mailer: resendMailer,
    // Logs instead of sending unless SMS_GATEWAY_MODE=live (A2P approval).
    sms: createTwilioSmsGateway(twilio),
    notion: createNotionTasks(getNotionConfig(), { siteUrl: getSiteUrl() }),
    triage: createOpenRouterTriage(),
    clock: systemClock,
    config: {
      adminEmails: getAdminNotificationEmails(),
      kylePersonalPhone: twilio?.kylePersonalPhone ?? null,
    },
  });
}

/**
 * Welcome each newly saved contact number (Client setup). The desk sends it
 * once per number; run this after the response. Never throws.
 */
export async function welcomeContactNumbers(phones: string[]): Promise<void> {
  if (phones.length === 0) return;
  try {
    const desk = createProductionTicketDesk();
    for (const phone of phones) {
      const result = await desk.welcomeContactNumber(phone);
      if (result.status !== "sent") {
        console.info(`[ticket-desk] welcome text ${result.status} for a saved number`);
      }
    }
  } catch (error) {
    console.error("[ticket-desk] welcome texts failed:", error);
  }
}
