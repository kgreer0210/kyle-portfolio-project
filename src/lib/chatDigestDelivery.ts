import type { SupabaseClient } from "@supabase/supabase-js";
import { scoreChatTranscript, type ChatLeadScoring } from "./chatLeadScoring";
import {
  ChatStorageError,
  getConversationTranscript,
  type ChatConversationRecord,
  type ChatMessageRecord,
} from "./chatStorage";
import { sendChatDigestEmail, type NotificationResult } from "./notifications";
import { errorSummary, SafeOperationError, safeOperationError } from "./safeError";
import { createAdminSupabaseClient } from "./supabase";
import { isTimeoutError, withTimeout } from "./withTimeout";

/**
 * Ends chat conversations and emails Kyle their digest, keeping delivery
 * state in chat_digest_deliveries (20270102195100_chat_digest_deliveries.sql).
 * /api/chat/end runs the first attempt; /api/cron/lead-delivery retries what
 * is left and ends conversations whose unload request never arrived.
 */

/** The first attempt plus four daily retries. */
export const MAX_DIGEST_ATTEMPTS = 5;
export const DIGEST_SWEEP_BATCH_SIZE = 25;
/** Far longer than one reply can stream (5 minutes) or a visitor pauses. */
export const IDLE_SECONDS = 60 * 60;
export const SCORING_TIMEOUT_MS = 20_000;
/** Longer than one attempt can take, so a live attempt keeps its claim. */
const LEASE_SECONDS = 600;
/** Also keeps one sweep from claiming the same digest twice. */
const RETRY_SECONDS = 600;
const DB_TIMEOUT_MS = 5_000;
const LOAD_TIMEOUT_MS = 10_000;
/** Earlier conversations whose messages give a continuation its context. */
const MAX_EARLIER_CONVERSATIONS = 5;
/** How long after the end a visitor's open tab may still add an email. */
const LATE_EMAIL_WINDOW_SECONDS = 7 * 24 * 60 * 60;

type DigestStatus = "pending" | "sent" | "not_configured" | "exhausted";

interface Claim {
  conversation_id: string;
  attempts: number;
  scoring_done: boolean;
  scoring: ChatLeadScoring | null;
  /** Set when this digest is sent again to carry an email left late. */
  late_email_base?: number | null;
  last_error: string | null;
}

async function rpc(db: SupabaseClient, name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await withTimeout(DB_TIMEOUT_MS, (signal) =>
    db.rpc(name, { ...args, p_now: new Date().toISOString() }).abortSignal(signal),
  );
  if (error) throw safeOperationError(name, error);
  return data;
}

/**
 * Read only after the conversation ended, when its messages and contact
 * details can no longer change, so every retry builds the same digest. The
 * one exception, a late email, takes over the claim and uses its own key.
 */
async function loadDigestSource(id: string): Promise<{
  conversation: ChatConversationRecord;
  endedAt: string;
  messages: ChatMessageRecord[];
}> {
  const { conversation, messages } = await getConversationTranscript(id);
  if (!conversation?.endedAt) throw new SafeOperationError("load chat digest", "NOT_FOUND");
  let all = messages;
  let earlier = conversation.continuedFrom;
  for (let i = 0; earlier && i < MAX_EARLIER_CONVERSATIONS; i += 1) {
    const previous = await getConversationTranscript(earlier);
    all = [...previous.messages, ...all];
    earlier = previous.conversation?.continuedFrom;
  }
  return { conversation, endedAt: conversation.endedAt, messages: all };
}

async function score(messages: ChatMessageRecord[], conversation: ChatConversationRecord) {
  try {
    return await withTimeout(SCORING_TIMEOUT_MS, (signal) =>
      scoreChatTranscript(
        messages,
        { name: conversation.visitorName, email: conversation.visitorEmail },
        signal,
      ),
    );
  } catch (error) {
    // An unscored digest still reaches Kyle.
    console.error("[chat-digest] scoring failed", errorSummary(error));
    return null;
  }
}

async function sendClaimed(db: SupabaseClient, claim: Claim) {
  const id = claim.conversation_id;
  const { conversation, endedAt, messages } = await withTimeout(LOAD_TIMEOUT_MS, () => loadDigestSource(id));

  let scoring = claim.scoring;
  if (!claim.scoring_done) {
    scoring = await score(messages, conversation);
    const saved = await rpc(db, "save_chat_digest_scoring", {
      p_conversation_id: id,
      p_attempt: claim.attempts,
      p_scoring: scoring,
    });
    if (saved !== true) throw new SafeOperationError("save_chat_digest_scoring", "CLAIM_LOST");
  }

  let result: NotificationResult = await sendChatDigestEmail(
    {
      conversationId: id,
      visitorName: conversation.visitorName,
      visitorEmail: conversation.visitorEmail,
      visitorPhone: conversation.visitorPhone,
      startedAt: conversation.startedAt,
      endedAt,
      transcript: messages.map((m) => ({ role: m.role, content: m.content })),
      scoring,
    },
    { idempotencyKey: claim.late_email_base != null ? `chat-digest/${id}/late-email` : `chat-digest/${id}` },
  );
  // An earlier attempt failed, so losing the configuration must not quietly
  // close the delivery.
  if (result.status === "not_configured" && claim.last_error) {
    result = { status: "failed", error: "not_configured" };
  }
  return { result, scored: scoring !== null };
}

/** Runs one claimed attempt and releases the claim. */
async function runClaimed(db: SupabaseClient, claim: Claim) {
  const conversationId = claim.conversation_id;
  let result: NotificationResult;
  let scored = claim.scoring !== null && claim.scoring !== undefined;
  let errored = false;
  try {
    ({ result, scored } = await sendClaimed(db, claim));
  } catch (error) {
    errored = true;
    console.error("[chat-digest] attempt failed", { conversationId, ...errorSummary(error) });
    result = { status: "failed", error: isTimeoutError(error) ? "db_timeout" : "attempt_error" };
  }
  const status = (await rpc(db, "finish_chat_digest", {
    p_conversation_id: conversationId,
    p_attempt: claim.attempts,
    p_result: result.status,
    p_error: result.status === "failed" ? result.error : null,
    p_max_attempts: MAX_DIGEST_ATTEMPTS,
    p_retry_seconds: RETRY_SECONDS,
  })) as DigestStatus | null;
  if (!status) throw new SafeOperationError("finish_chat_digest", "CLAIM_LOST");
  if (status === "exhausted") {
    console.error("[chat-digest] gave up after the last attempt", { conversationId });
  }
  return { status, scored, errored };
}

export type FinalizeResult =
  | { outcome: "not_found" | "already_ended" | "empty" }
  | { outcome: "claimed"; scored: boolean; digest: DigestStatus };

/**
 * Ends a conversation and makes the first attempt at its digest. Throws
 * ChatStorageError only when the conversation could not be ended; after
 * that the digest is queued and the sweep finishes it.
 */
export async function finalizeChatConversation(input: {
  conversationId: string;
  status: "completed" | "abandoned";
  visitorName: string | null;
  visitorEmail: string | null;
}): Promise<FinalizeResult> {
  const db = createAdminSupabaseClient();
  let claim: { outcome?: string; attempt?: number } | null;
  try {
    claim = (await rpc(db, "finalize_chat_conversation", {
      p_conversation_id: input.conversationId,
      p_status: input.status,
      p_visitor_name: input.visitorName,
      p_visitor_email: input.visitorEmail,
      p_lease_seconds: LEASE_SECONDS,
    })) as typeof claim;
  } catch (error) {
    const summary = errorSummary(error);
    console.error("[chat-digest] claim failed", summary);
    throw new ChatStorageError("write", summary.code);
  }

  const outcome = claim?.outcome;
  if (outcome === "not_found" || outcome === "already_ended" || outcome === "empty") {
    return { outcome };
  }
  if (outcome !== "claimed" || typeof claim?.attempt !== "number") {
    console.error("[chat-digest] claim failed", { code: "BAD_RESULT" });
    throw new ChatStorageError("write", "BAD_RESULT");
  }

  return {
    outcome,
    ...(await runFirstAttempt(db, {
      conversation_id: input.conversationId,
      attempts: claim.attempt,
      scoring_done: false,
      scoring: null,
      last_error: null,
    })),
  };
}

async function runFirstAttempt(db: SupabaseClient, claim: Claim) {
  try {
    const { status, scored } = await runClaimed(db, claim);
    return { scored, digest: status };
  } catch (error) {
    // The claim runs out with its lease.
    console.error("[chat-digest] could not finish attempt", {
      conversationId: claim.conversation_id,
      ...errorSummary(error),
    });
    return { scored: false, digest: "pending" as const };
  }
}

/**
 * Records an email left after the conversation ended and sends the digest
 * again with it. The database allows this once per conversation and never
 * replaces a captured email. Throws ChatStorageError when it could not be
 * recorded.
 */
export async function addLateChatEmail(conversationId: string, visitorEmail: string): Promise<void> {
  const db = createAdminSupabaseClient();
  let rows: Claim[] | null;
  try {
    rows = (await rpc(db, "add_late_chat_email", {
      p_conversation_id: conversationId,
      p_visitor_email: visitorEmail,
      p_window_seconds: LATE_EMAIL_WINDOW_SECONDS,
      p_lease_seconds: LEASE_SECONDS,
    })) as Claim[] | null;
  } catch (error) {
    const summary = errorSummary(error);
    console.error("[chat-digest] late email failed", summary);
    throw new ChatStorageError("write", summary.code);
  }
  if (rows?.[0]) await runFirstAttempt(db, rows[0]);
}

export interface ChatDigestSweepResult {
  attempted: number;
  sent: number;
  notConfigured: number;
  retrying: number;
  exhausted: number;
  errors: number;
}

/** Delivers due digests one at a time, up to a batch and a deadline. */
export async function sweepChatDigests({
  deadline,
  limit = DIGEST_SWEEP_BATCH_SIZE,
}: {
  deadline: number;
  limit?: number;
}): Promise<ChatDigestSweepResult> {
  const db = createAdminSupabaseClient();
  const result = { attempted: 0, sent: 0, notConfigured: 0, retrying: 0, exhausted: 0, errors: 0 };
  while (result.attempted < limit && Date.now() < deadline) {
    const rows = (await rpc(db, "claim_chat_digest", {
      p_max_attempts: MAX_DIGEST_ATTEMPTS,
      p_lease_seconds: LEASE_SECONDS,
      p_idle_seconds: IDLE_SECONDS,
    })) as Claim[] | null;
    const claim = rows?.[0];
    if (!claim) break;
    result.attempted += 1;
    try {
      const { status, errored } = await runClaimed(db, claim);
      if (errored) result.errors += 1;
      if (status === "pending") result.retrying += 1;
      else if (status === "not_configured") result.notConfigured += 1;
      else result[status] += 1;
    } catch (error) {
      result.errors += 1;
      console.error("[chat-digest] could not finish attempt", {
        conversationId: claim.conversation_id,
        ...errorSummary(error),
      });
    }
  }
  return result;
}
