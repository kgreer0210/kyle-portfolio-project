/**
 * Production adapters for the ticket desk's ports: Supabase (service role),
 * Resend, Twilio (SMS, disabled by default), Notion, the OpenRouter triage,
 * and the system clock. Server-only: never import this from client components.
 */
import { getAdminNotificationEmails, getSiteUrl } from "@/lib/crm";
import {
  listClientContactEmails,
  sendTicketDoneEmail,
  sendTicketReplyEmail,
} from "@/lib/crm-notifications";
import { createNotionTasks, getNotionConfig } from "@/lib/notionTasks";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { uploadTicketAttachments } from "@/lib/ticket-attachments";
import { errorSummary, SafeOperationError, safeOperationError } from "@/lib/safeError";
import { createTicketDesk, type TicketDesk } from "@/lib/ticketDesk/desk";
import type {
  Clock,
  DeskMessage,
  DeskTicket,
  Mailer,
  NotionTaskStatus,
  RelayAlert,
  RelayReplyOutcome,
  TextContact,
  TicketFollowUp,
  FollowUpTriage,
  HeldConversation,
  HeldConversationState,
  HeldText,
  OutboundClientTextOutcome,
  TicketFollowUpSend,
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
  "id, number, organization_id, created_by, type, channel, status, priority, category, title, description, done_at, last_activity_at, ai_triaged_at, created_at, updated_at, organizations(name)";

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
    revision: row.updated_at as string,
  };
}

function toHeldConversation(row: Record<string, unknown>): HeldConversation {
  return {
    id: row.id as string,
    number: row.number as number,
    organizationId: row.organization_id as string,
    organizationName:
      (row.organizations as { name?: string | null } | null)?.name || "Unknown organization",
    state: row.state as HeldConversationState,
    ticketId: (row.ticket_id as string | null) ?? null,
    heldAt: row.held_at as string,
  };
}

const HELD_CONVERSATION_COLUMNS = "id, number, organization_id, state, ticket_id, held_at, organizations(name)";

const OUTBOUND_OUTCOMES: readonly OutboundClientTextOutcome[] = [
  "authorized",
  "sending",
  "revoked",
  "sent",
  "not_sent",
  "released",
];

function isHeldConversationState(value: string | null): value is HeldConversationState {
  return value === "held" || value === "approved" || value === "answered" || value === "ignored";
}

function isOutboundOutcome(value: string | null): value is OutboundClientTextOutcome {
  return OUTBOUND_OUTCOMES.includes(value as OutboundClientTextOutcome);
}

function toHeldText(row: Record<string, unknown>): HeldText {
  return {
    id: row.id as string,
    heldConversationId: row.held_conversation_id as string,
    fromNumber: row.from_number as string,
    body: row.body as string,
    receivedAt: row.received_at as string,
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
        throw safeOperationError("createTicket", error);
      }
      return toDeskTicket(data);
    },

    async getTicket(ticketId) {
      const { data, error } = await supabase
        .from("tickets")
        .select(ticketColumns)
        .eq("id", ticketId)
        .maybeSingle();
      if (error) throw safeOperationError("getTicket", error);
      return data ? toDeskTicket(data) : null;
    },

    async postTicketReply(input) {
      const { data, error } = await supabase.rpc("desk_post_ticket_reply", {
        p_ticket_id: input.ticketId,
        p_author_id: input.authorId,
        p_visibility: input.visibility,
        p_channel: input.channel,
        p_body: input.body,
        p_external_message_id: input.externalMessageId,
        p_at: input.at,
        p_reopens: input.reopens,
      });
      if (error) throw safeOperationError("post ticket reply", error);
      const row = ((data ?? []) as Array<{
        message_id: string;
        duplicate: boolean;
        previous_status: TicketStatus;
        reopened: boolean;
      }>)[0];
      if (!row) return null;
      return {
        messageId: row.message_id,
        duplicate: row.duplicate,
        previousStatus: row.previous_status,
        reopened: row.reopened,
      };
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
        throw safeOperationError("addMessage", error);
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
      if (options?.expectedRevision) {
        query = query.eq("updated_at", options.expectedRevision);
      }
      const { data, error } = await query.select("id").maybeSingle();
      if (error) throw safeOperationError("updateTicket", error);
      return Boolean(data);
    },

    listClientEmails(organizationId) {
      return listClientContactEmails(organizationId);
    },

    async findContactByPhone(phoneE164): Promise<TextContact | null> {
      const { data, error } = await supabase
        .from("contact_phone_numbers")
        .select("organization_id, contact_name, phone_e164, organizations(name, billing_type)")
        .eq("phone_e164", phoneE164)
        .maybeSingle();
      if (error) throw safeOperationError("findContactByPhone", error);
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
      if (error) throw safeOperationError("findLatestTicket", error);
      return data ? toDeskTicket(data) : null;
    },

    async holdClientText({ claim, organizationId, body, joinSince }) {
      const { data, error } = await supabase.rpc("desk_hold_client_text", {
        p_provider_message_id: claim.providerMessageId,
        p_from_number: claim.fromNumber,
        p_received_at: claim.receivedAt,
        p_organization_id: organizationId,
        p_body: body,
        p_join_since: joinSince,
      });
      if (error) throw safeOperationError("hold client text", error);
      // The RPC returns what it wrote: a separate read could fail after the
      // commit, and the retry would then be a duplicate that never alerts.
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_ticket?: Record<string, unknown> | null;
          out_conversation?: Record<string, unknown> | null;
          out_is_new?: boolean | null;
          out_held_text?: Record<string, unknown> | null;
        }>
      )[0];
      if (row?.out_status === "held" && row.out_conversation && row.out_held_text) {
        return {
          status: "held",
          conversation: toHeldConversation(row.out_conversation),
          isNew: row.out_is_new === true,
          heldText: toHeldText(row.out_held_text),
        };
      }
      if (row?.out_status === "duplicate") return { status: "duplicate" };
      if (row?.out_status === "rerouted") return { status: "rerouted" };
      if (row?.out_status === "join" && row.out_ticket) {
        return { status: "join", ticket: toDeskTicket(row.out_ticket) };
      }
      throw safeOperationError("hold client text", null);
    },

    async listHeldTexts(heldConversationId) {
      const { data, error } = await supabase
        .from("held_texts")
        .select("id, held_conversation_id, from_number, body, received_at")
        .eq("held_conversation_id", heldConversationId)
        .order("received_at", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) throw safeOperationError("listHeldTexts", error);
      return ((data ?? []) as Array<Record<string, unknown>>).map(toHeldText);
    },

    async listHeldTextsForTicket(ticketId) {
      const { data, error } = await supabase
        .from("held_conversations")
        .select("id")
        .eq("ticket_id", ticketId)
        .maybeSingle();
      if (error) throw safeOperationError("listHeldTextsForTicket", error);
      if (!data) return [];
      const texts = await supabase
        .from("held_texts")
        .select("id, held_conversation_id, from_number, body, received_at")
        .eq("held_conversation_id", data.id as string)
        .order("received_at", { ascending: true })
        .order("created_at", { ascending: true });
      if (texts.error) throw safeOperationError("listHeldTextsForTicket", texts.error);
      return ((texts.data ?? []) as Array<Record<string, unknown>>).map(toHeldText);
    },

    async approveHeldConversation({ heldConversationId, claim, settledBy, titles, reply, at }) {
      const { data, error } = await supabase.rpc("desk_approve_held_conversation", {
        p_held_conversation_id: heldConversationId,
        p_relay_provider_message_id: claim?.providerMessageId ?? null,
        p_reply_text: claim?.body ?? null,
        p_received_at: claim?.receivedAt ?? null,
        p_settled_by: settledBy,
        p_titles: titles,
        p_author_id: reply?.authorId ?? null,
        p_reply_body: reply?.body ?? null,
        p_at: at,
      });
      if (error) throw safeOperationError("approve held conversation", error);
      // The RPC returns the new Ticket itself: a read after the commit could
      // fail and leave the approval's follow-up for a retry to find.
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_ticket?: Record<string, unknown> | null;
          out_reply_message_id?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "approved":
          if (!row.out_ticket) break;
          return {
            status: "approved",
            ticket: toDeskTicket(row.out_ticket),
            replyMessageId: row.out_reply_message_id ?? null,
          };
        case "already_approved":
          if (!row.out_ticket) break;
          return { status: "already_approved", ticket: toDeskTicket(row.out_ticket) };
        case "duplicate":
        case "not_found":
        case "answered":
        case "ignored":
          return { status: row.out_status };
      }
      throw safeOperationError("approve held conversation", null);
    },

    async recordTextKeyword({ claim, consent }) {
      // Append-only: a later START or STOP is a new row, never an update.
      const { data, error } = await supabase.rpc("desk_record_text_keyword", {
        p_provider_message_id: claim.providerMessageId,
        p_from_number: claim.fromNumber,
        p_received_at: claim.receivedAt,
        p_keyword: consent?.keyword ?? null,
        p_consent: consent?.consent ?? null,
      });
      if (error) throw safeOperationError("record text keyword", error);
      return data === true;
    },

    async appendClientText({ claim, organizationId, ticketId, body }) {
      const { data, error } = await supabase.rpc("desk_append_client_text", {
        p_provider_message_id: claim.providerMessageId,
        p_from_number: claim.fromNumber,
        p_received_at: claim.receivedAt,
        p_organization_id: organizationId,
        p_ticket_id: ticketId,
        p_body: body,
      });
      if (error) throw safeOperationError("append client text", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_message_id: string | null;
          out_previous_status: TicketStatus | null;
        }>
      )[0];
      if (row?.out_status === "appended" && row.out_message_id && row.out_previous_status) {
        return {
          status: "appended",
          messageId: row.out_message_id,
          previousStatus: row.out_previous_status,
        };
      }
      if (row?.out_status === "duplicate") return { status: "duplicate" };
      if (row?.out_status === "rerouted") return { status: "rerouted" };
      throw safeOperationError("append client text", null);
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
      if (error) throw safeOperationError("findTextNumberForTicket", error);
      return (data?.from_number as string | undefined) ?? null;
    },

    async authorizeClientText({ ticketId, organizationId, kind, at }) {
      const { data, error } = await supabase.rpc("desk_authorize_client_text", {
        p_ticket_id: ticketId,
        p_organization_id: organizationId,
        p_kind: kind,
        p_at: at,
      });
      if (error) throw safeOperationError("authorize client text", error);
      const row = (
        (data ?? []) as Array<{ out_status: string; out_to_number: string | null; out_outbound_id: string | null }>
      )[0];
      switch (row?.out_status) {
        case "authorized":
          if (!row.out_to_number || !row.out_outbound_id) break;
          return { status: "authorized", to: row.out_to_number, outboundId: row.out_outbound_id };
        case "wrong_client":
        case "no_number":
        case "not_client_number":
        case "texting_off":
        case "opted_out":
          return { status: row.out_status };
      }
      throw new SafeOperationError("authorize client text");
    },

    async confirmClientText({ outboundId, organizationId }) {
      const { data, error } = await supabase.rpc("desk_confirm_client_text", {
        p_outbound_id: outboundId,
        p_organization_id: organizationId,
      });
      if (error) throw safeOperationError("confirm client text", error);
      const row = ((data ?? []) as Array<{ out_status: string; out_to_number: string | null }>)[0];
      switch (row?.out_status) {
        case "confirmed":
          if (!row.out_to_number) break;
          return { status: "confirmed", to: row.out_to_number };
        case "wrong_client":
        case "not_client_number":
        case "texting_off":
        case "opted_out":
        case "already_started":
        case "revoked":
          return { status: row.out_status };
      }
      throw new SafeOperationError("confirm client text");
    },

    async recordClientTextResult(outboundId, providerMessageId) {
      const { error } = await supabase
        .from("outbound_client_texts")
        .update({
          outcome: providerMessageId ? "sent" : "not_sent",
          provider_message_id: providerMessageId,
        })
        .eq("id", outboundId);
      if (error) throw safeOperationError("record client text result", error);
    },

    async authorizeHeldAnswer({ heldConversationId, organizationId, providerMessageId, replyText, body, at }) {
      const { data, error } = await supabase.rpc("desk_authorize_held_answer", {
        p_held_conversation_id: heldConversationId,
        p_organization_id: organizationId,
        p_provider_message_id: providerMessageId,
        p_at: at,
        p_reply_text: replyText,
        p_body: body,
      });
      if (error) throw safeOperationError("authorize held answer", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_to_number: string | null;
          out_outbound_id: string | null;
          out_outcome: string | null;
          out_authorized_at: string | null;
          out_sending_at: string | null;
          out_held_conversation_id?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "authorized":
          if (!row.out_to_number || !row.out_outbound_id) break;
          return { status: "authorized", to: row.out_to_number, outboundId: row.out_outbound_id };
        case "resumed":
          if (!row.out_outbound_id || !isOutboundOutcome(row.out_outcome) || !row.out_authorized_at) break;
          return {
            status: "resumed",
            outboundId: row.out_outbound_id,
            outcome: row.out_outcome,
            authorizedAt: row.out_authorized_at,
            sendingAt: row.out_sending_at ?? null,
          };
        case "other_conversation":
          if (!row.out_held_conversation_id) break;
          return { status: "other_conversation", heldConversationId: row.out_held_conversation_id };
        case "duplicate":
        case "settled":
        case "wrong_client":
        case "no_number":
        case "not_client_number":
        case "texting_off":
        case "opted_out":
          return { status: row.out_status };
      }
      throw new SafeOperationError("authorize held answer");
    },

    async answerHeldConversation({ claim, heldConversationId, body, outboundId, authorId, authorLookupFailed, at }) {
      const { data, error } = await supabase.rpc("desk_answer_held_conversation", {
        p_provider_message_id: claim.providerMessageId,
        p_reply_text: claim.body,
        p_received_at: claim.receivedAt,
        p_held_conversation_id: heldConversationId,
        p_body: body,
        p_outbound_id: outboundId,
        p_author_id: authorId,
        p_author_lookup_failed: authorLookupFailed ?? false,
        p_at: at,
      });
      if (error) throw safeOperationError("answer held conversation", error);
      switch (data) {
        case "duplicate":
          return null;
        case "held":
        case "approved":
        case "answered":
        case "ignored":
          return data;
        default:
          throw new SafeOperationError("answer held conversation");
      }
    },

    async releaseHeldAnswer(outboundId) {
      const { error } = await supabase.rpc("desk_release_held_answer", { p_outbound_id: outboundId });
      if (error) throw safeOperationError("release held answer", error);
    },

    async listStaleHeldAnswers(before) {
      const { data, error } = await supabase.rpc("desk_list_stale_held_answers", { p_before: before });
      if (error) throw safeOperationError("list stale held answers", error);
      return ((data ?? []) as Array<{ out_outbound_id: string }>).map((row) => row.out_outbound_id);
    },

    async settleStaleHeldAnswer({ outboundId, before, authorId, at }) {
      const { data, error } = await supabase.rpc("desk_settle_stale_held_answer", {
        p_outbound_id: outboundId,
        p_before: before,
        p_author_id: authorId,
        p_at: at,
      });
      if (error) throw safeOperationError("settle stale held answer", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_held_conversation_id?: string | null;
          out_state?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "skipped":
          return { status: "skipped" };
        case "not_sent":
        case "uncertain":
        case "answered":
          if (!row.out_held_conversation_id || !isHeldConversationState(row.out_state ?? null)) break;
          return {
            status: row.out_status,
            heldConversationId: row.out_held_conversation_id,
            state: row.out_state as HeldConversationState,
          };
      }
      throw new SafeOperationError("settle stale held answer");
    },

    async findHeldAnswerSend(providerMessageId) {
      const { data, error } = await supabase
        .from("outbound_client_texts")
        .select("held_conversation_id")
        .eq("relay_provider_message_id", providerMessageId)
        .eq("kind", "answer")
        .maybeSingle();
      if (error) throw safeOperationError("findHeldAnswerSend", error);
      const heldConversationId = (data?.held_conversation_id as string | null | undefined) ?? null;
      return heldConversationId ? { heldConversationId } : null;
    },

    async ignoreHeldConversation({ heldConversationId, claim, settledBy, at }) {
      const { data, error } = await supabase.rpc("desk_ignore_held_conversation", {
        p_held_conversation_id: heldConversationId,
        p_relay_provider_message_id: claim?.providerMessageId ?? null,
        p_reply_text: claim?.body ?? null,
        p_received_at: claim?.receivedAt ?? null,
        p_settled_by: settledBy,
        p_at: at,
      });
      if (error) throw safeOperationError("ignore held conversation", error);
      switch (data) {
        case "ignored":
        case "approved":
        case "answered":
        case "not_found":
        case "duplicate":
          return data;
        default:
          throw new SafeOperationError("ignore held conversation");
      }
    },

    async getHeldConversation(id) {
      const { data, error } = await supabase
        .from("held_conversations")
        .select(HELD_CONVERSATION_COLUMNS)
        .eq("id", id)
        .maybeSingle();
      if (error) throw safeOperationError("getHeldConversation", error);
      return data ? toHeldConversation(data as Record<string, unknown>) : null;
    },

    async findHeldConversationByNumber(number) {
      const { data, error } = await supabase
        .from("held_conversations")
        .select(HELD_CONVERSATION_COLUMNS)
        .eq("number", number)
        .maybeSingle();
      if (error) throw safeOperationError("findHeldConversationByNumber", error);
      return data ? toHeldConversation(data as Record<string, unknown>) : null;
    },

    async findRelayReply(providerMessageId) {
      const { data, error } = await supabase
        .from("relay_replies")
        .select("outcome, ticket_id")
        .eq("provider_message_id", providerMessageId)
        .maybeSingle();
      if (error) throw safeOperationError("findRelayReply", error);
      if (!data) return null;
      return {
        outcome: data.outcome as RelayReplyOutcome["outcome"],
        ticketId: (data.ticket_id as string | null) ?? null,
      };
    },

    async claimTicketFollowUp(ticketId) {
      const { data, error } = await supabase.rpc("desk_claim_ticket_follow_up", {
        p_ticket_id: ticketId,
      });
      if (error) throw safeOperationError("claim ticket follow-up", error);
      const row = data as Record<string, unknown> | null;
      if (!row) return null;
      return {
        ticketId: row.ticket_id as string,
        kind: row.kind as TicketFollowUp["kind"],
        splitFromTicketId: (row.split_from_ticket_id as string | null) ?? null,
        replyMessageId: (row.reply_message_id as string | null) ?? null,
        welcomePhone: (row.welcome_phone as string | null) ?? null,
        replyAttempted: row.reply_attempted_at != null,
        replyDelivered: row.reply_delivered_at != null,
        kyleAlertAttempted: row.kyle_alert_attempted_at != null,
        kyleAlerted: row.kyle_alerted_at != null,
        triage: toFollowUpTriage(row.triage),
      };
    },

    async saveTicketFollowUpTriage(ticketId, triage) {
      const { error } = await supabase
        .from("ticket_follow_ups")
        .update({ triage: { summary: triage.summary, flags: triage.flags } })
        .eq("ticket_id", ticketId);
      if (error) throw safeOperationError("saveTicketFollowUpTriage", error);
    },

    async listUnfinishedTicketFollowUps(withinDays) {
      const now = Date.now();
      const leaseCutoff = new Date(now - 10 * 60 * 1000).toISOString();
      const createdCutoff = new Date(now - withinDays * 24 * 60 * 60 * 1000).toISOString();
      const { data, error } = await supabase
        .from("ticket_follow_ups")
        .select("ticket_id")
        .is("done_at", null)
        .gte("created_at", createdCutoff)
        .or(`claimed_at.is.null,claimed_at.lt.${leaseCutoff}`)
        .order("created_at", { ascending: true })
        .limit(50);
      if (error) throw safeOperationError("listUnfinishedTicketFollowUps", error);
      return (data ?? []).map((row) => row.ticket_id as string);
    },

    async getMessage(messageId) {
      const { data, error } = await supabase
        .from("ticket_messages")
        .select(messageColumns)
        .eq("id", messageId)
        .maybeSingle();
      if (error) throw safeOperationError("getMessage", error);
      return data ? toDeskMessage(data) : null;
    },

    async startTicketFollowUpSend(ticketId, send) {
      const { attempted, delivered } = followUpSendColumns[send];
      const { data, error } = await supabase
        .from("ticket_follow_ups")
        .update({ [attempted]: new Date().toISOString() })
        .eq("ticket_id", ticketId)
        .is(attempted, null)
        .is(delivered, null)
        .select("ticket_id")
        .maybeSingle();
      if (error) throw safeOperationError("startTicketFollowUpSend", error);
      return Boolean(data);
    },

    async settleTicketFollowUpSend(ticketId, send, outcome) {
      const { attempted, delivered } = followUpSendColumns[send];
      const { error } = await supabase
        .from("ticket_follow_ups")
        .update(outcome === "sent" ? { [delivered]: new Date().toISOString() } : { [attempted]: null })
        .eq("ticket_id", ticketId)
        .is(delivered, null);
      if (error) throw safeOperationError("settleTicketFollowUpSend", error);
    },

    async markTicketFollowUpDone(ticketId) {
      const { error } = await supabase
        .from("ticket_follow_ups")
        .update({ done_at: new Date().toISOString() })
        .eq("ticket_id", ticketId)
        .is("done_at", null);
      if (error) throw safeOperationError("markTicketFollowUpDone", error);
    },

    async isTextingDisabled(phoneE164) {
      const { data, error } = await supabase
        .from("contact_phone_numbers")
        .select("texting_enabled")
        .eq("phone_e164", phoneE164)
        .maybeSingle();
      if (error) throw safeOperationError("isTextingDisabled", error);
      return data?.texting_enabled === false;
    },

    async isTextOptedOut(phoneE164) {
      // The one consent and opt-out record (`sms_consents`, #175) decides.
      const { data, error } = await supabase.rpc("sms_is_opted_out", {
        p_phone_e164: phoneE164,
      });
      if (error) throw safeOperationError("isTextOptedOut", error);
      return data === true;
    },

    async claimWelcomeText(phoneE164, at) {
      const { error } = await supabase
        .from("contact_phone_welcome_texts")
        .insert({ phone_e164: phoneE164, sent_at: at });
      if (!error) return true;
      // Unique violation: this number already got its welcome text.
      if (error.code === "23505") return false;
      throw safeOperationError("claimWelcomeText", error);
    },

    async releaseWelcomeText(phoneE164) {
      const { error } = await supabase
        .from("contact_phone_welcome_texts")
        .delete()
        .eq("phone_e164", phoneE164);
      if (error) throw safeOperationError("releaseWelcomeText", error);
    },

    async getOrganizationNotionClient(organizationId) {
      const { data, error } = await supabase
        .from("organization_notion_links")
        .select("notion_client_page_id")
        .eq("organization_id", organizationId)
        .maybeSingle();
      if (error) throw safeOperationError("getOrganizationNotionClient", error);
      return (data?.notion_client_page_id as string | undefined) ?? null;
    },

    async getTicketNotionTask(ticketId) {
      const { data, error } = await supabase
        .from("ticket_notion_tasks")
        .select("ticket_id, notion_task_id, notion_status, reset_pending, task_revision")
        .eq("ticket_id", ticketId)
        .maybeSingle();
      if (error) throw safeOperationError("getTicketNotionTask", error);
      return data ? toTicketNotionTask(data) : null;
    },

    async startNotionTaskCreate(ticketId, at) {
      const { error } = await supabase
        .from("ticket_notion_task_creates")
        .insert({ ticket_id: ticketId, attempted_at: at });
      if (!error) return { status: "started" };
      // Unique violation: an earlier create claimed it.
      if (error.code !== "23505") throw safeOperationError("startNotionTaskCreate", error);
      const { data, error: readError } = await supabase
        .from("ticket_notion_task_creates")
        .select("attempted_at, notion_task_id, uncertain_at")
        .eq("ticket_id", ticketId)
        .single();
      if (readError || !data) throw safeOperationError("startNotionTaskCreate", readError);
      return {
        status: "attempted",
        attemptedAt: data.attempted_at as string,
        taskId: (data.notion_task_id as string | null) ?? null,
        uncertainNoticed: data.uncertain_at != null,
      };
    },

    async releaseNotionTaskCreate(ticketId) {
      const { error } = await supabase
        .from("ticket_notion_task_creates")
        .delete()
        .eq("ticket_id", ticketId)
        .is("notion_task_id", null);
      if (error) throw safeOperationError("releaseNotionTaskCreate", error);
    },

    async recordNotionTaskCreated(ticketId, taskId) {
      const { error } = await supabase
        .from("ticket_notion_task_creates")
        .update({ notion_task_id: taskId })
        .eq("ticket_id", ticketId);
      if (error) throw safeOperationError("recordNotionTaskCreated", error);
    },

    async markNotionTaskCreateUncertain(ticketId, at) {
      const { data, error } = await supabase
        .from("ticket_notion_task_creates")
        .update({ uncertain_at: at })
        .eq("ticket_id", ticketId)
        .is("notion_task_id", null)
        .is("uncertain_at", null)
        .select("ticket_id")
        .maybeSingle();
      if (error) throw safeOperationError("markNotionTaskCreateUncertain", error);
      return Boolean(data);
    },

    async saveTicketNotionTask(input) {
      const { error } = await supabase.from("ticket_notion_tasks").insert({
        ticket_id: input.ticketId,
        organization_id: input.organizationId,
        notion_task_id: input.taskId,
        notion_status: "To do",
      });
      if (error) throw safeOperationError("saveTicketNotionTask", error);
    },

    async startRelayAlert(alert) {
      const { data, error } = await supabase
        .from("relay_alerts")
        .insert({
          ticket_id: alert.ticketId,
          unmatched_text_id: alert.unmatchedTextId ?? null,
          held_conversation_id: alert.heldConversationId ?? null,
          message_id: alert.messageId,
          body: alert.body,
          sent_at: alert.sentAt,
          provider_message_id: null,
          pending: true,
        })
        .select("id")
        .single();
      if (error || !data) throw safeOperationError("startRelayAlert", error);
      return data.id as string;
    },

    async finishRelayAlert(alertId, providerMessageId) {
      const { error } = await supabase
        .from("relay_alerts")
        .update({ provider_message_id: providerMessageId, pending: false })
        .eq("id", alertId)
        .eq("pending", true);
      if (error) throw safeOperationError("finishRelayAlert", error);
    },

    async discardRelayAlert(alertId) {
      const { error } = await supabase.from("relay_alerts").delete().eq("id", alertId).eq("pending", true);
      if (error) throw safeOperationError("discardRelayAlert", error);
    },

    async findLatestRelayAlert({ since, ticketId, heldConversationId }): Promise<RelayAlert | null> {
      // Alerts Twilio accepted (a provider SID) or still pending (outcome
      // never recorded) can be answered; one known not to have gone can't.
      let query = supabase
        .from("relay_alerts")
        .select(
          "ticket_id, unmatched_text_id, held_conversation_id, message_id, body, sent_at, provider_message_id, pending",
        )
        .or("provider_message_id.not.is.null,pending.is.true")
        .gte("sent_at", since);
      if (ticketId !== undefined) query = query.eq("ticket_id", ticketId);
      if (heldConversationId !== undefined) query = query.eq("held_conversation_id", heldConversationId);
      const { data, error } = await query
        .order("sent_at", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw safeOperationError("findLatestRelayAlert", error);
      if (!data) return null;
      return {
        ticketId: (data.ticket_id as string | null) ?? null,
        ...(data.unmatched_text_id ? { unmatchedTextId: data.unmatched_text_id as string } : {}),
        ...(data.held_conversation_id ? { heldConversationId: data.held_conversation_id as string } : {}),
        messageId: (data.message_id as string | null) ?? null,
        body: data.body as string,
        sentAt: data.sent_at as string,
        providerMessageId: (data.provider_message_id as string | null) ?? null,
        ...(data.pending === true ? { pending: true } : {}),
      };
    },

    async hasPendingRelayAlert({ since }) {
      const { count, error } = await supabase
        .from("relay_alerts")
        .select("id", { count: "exact", head: true })
        .eq("pending", true)
        .gte("sent_at", since);
      if (error) throw safeOperationError("hasPendingRelayAlert", error);
      return (count ?? 0) > 0;
    },

    async findTicketByNumber(number) {
      const { data, error } = await supabase
        .from("tickets")
        .select(ticketColumns)
        .eq("number", number)
        .maybeSingle();
      if (error) throw safeOperationError("findTicketByNumber", error);
      return data ? toDeskTicket(data) : null;
    },

    async findAdminAuthor() {
      const { data, error } = await supabase
        .from("profiles")
        .select("id, email")
        .eq("role", "admin")
        .order("created_at", { ascending: true })
        .limit(20);
      if (error) throw safeOperationError("findAdminAuthor", error);
      const admins = (data ?? []) as Array<{ id: string; email: string }>;
      const kyleEmails = getAdminNotificationEmails();
      const admin =
        admins.find((profile) => kyleEmails.includes(profile.email.toLowerCase())) ?? admins[0];
      return admin ? { id: admin.id, email: admin.email } : null;
    },

    async findLatestJoinedText(ticketId) {
      // The inbound text's direct link to the message it became.
      const { data, error } = await supabase
        .from("inbound_texts")
        .select("from_number, message_id, ticket_messages(id, body)")
        .eq("ticket_id", ticketId)
        .not("message_id", "is", null)
        // Never the Ticket's opener, including a text already split off.
        .eq("opens_ticket", false)
        .order("received_at", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw safeOperationError("find joined text", error);
      const message = data?.ticket_messages as unknown as { id: string; body: string } | null;
      if (!data || !message) return null;
      return { messageId: message.id, body: message.body, fromNumber: data.from_number as string };
    },

    async splitText({ claim, messageId, fromTicketId, title, reply, at }) {
      const { data, error } = await supabase.rpc("desk_split_text", {
        p_relay_provider_message_id: claim.providerMessageId,
        p_reply_text: claim.body,
        p_received_at: claim.receivedAt,
        p_message_id: messageId,
        p_from_ticket_id: fromTicketId,
        p_title: title,
        p_author_id: reply?.authorId ?? null,
        p_reply_body: reply?.body ?? null,
        p_at: at,
      });
      if (error) throw safeOperationError("split text", error);
      // The RPC returns the new Ticket itself: a read after the commit could
      // fail and leave the split's follow-up for a retry to find.
      const row = (
        (data ?? []) as Array<{ reply_message_id: string | null; out_ticket: Record<string, unknown> | null }>
      )[0];
      if (!row) return null;
      if (!row.out_ticket) throw safeOperationError("split text", null);
      return { ticket: toDeskTicket(row.out_ticket), replyMessageId: row.reply_message_id ?? null };
    },

    async postRelayReplyMessage({ claim, ticketId, authorId, body, at }) {
      const { data, error } = await supabase.rpc("desk_post_relay_reply", {
        p_provider_message_id: claim.providerMessageId,
        p_reply_text: claim.body,
        p_received_at: claim.receivedAt,
        p_ticket_id: ticketId,
        p_author_id: authorId,
        p_body: body,
        p_at: at,
      });
      if (error) throw safeOperationError("post relay reply", error);
      return (data as string | null) ?? null;
    },

    async ignoreUnmatchedTextByRelay({ claim, unmatchedTextId, at }) {
      const { data, error } = await supabase.rpc("desk_ignore_unmatched_text_by_relay", {
        p_provider_message_id: claim.providerMessageId,
        p_reply_text: claim.body,
        p_received_at: claim.receivedAt,
        p_unmatched_text_id: unmatchedTextId,
        p_at: at,
      });
      if (error) throw safeOperationError("ignore unmatched text by relay", error);
      switch (data) {
        case "ignored":
        case "already_assigned":
        case "not_found":
        case "duplicate":
          return data;
        default:
          throw new SafeOperationError("ignore unmatched text by relay");
      }
    },

    async recordRelayReply(claim, outcome, settles) {
      // The claim and its outcome in one insert: never a bare claim. Fenced
      // on the MessageSid: false when it is logged, or another path claimed
      // it. With `settles`, the refused answer send is marked not sent in
      // the same transaction.
      const { data, error } = await supabase.rpc("desk_record_relay_reply", {
        p_provider_message_id: claim.providerMessageId,
        p_body: claim.body,
        p_received_at: claim.receivedAt,
        p_outcome: outcome.outcome,
        p_reason: outcome.reason,
        p_ticket_id: outcome.ticketId,
        p_message_id: outcome.messageId,
        p_unmatched_text_id: outcome.unmatchedTextId ?? null,
        p_held_conversation_id: outcome.heldConversationId ?? null,
        p_outbound_id: settles?.outboundId ?? null,
      });
      if (error) throw safeOperationError("record relay reply", error);
      if (typeof data !== "boolean") throw new SafeOperationError("record relay reply");
      return data;
    },

    async recordUnmatchedText(input) {
      const { data, error } = await supabase.rpc("desk_record_unmatched_text", {
        p_provider_message_id: input.providerMessageId,
        p_from_number: input.fromNumber,
        p_body: input.body,
        p_received_at: input.receivedAt,
      });
      if (error) throw safeOperationError("record unmatched text", error);
      const row = ((data ?? []) as Array<Record<string, unknown>>)[0];
      if (!row) throw new Error("record unmatched text: no result");
      if (row.out_status === "matched") return { status: "matched" };
      if (row.out_status === "duplicate") return { status: "duplicate" };
      if (row.out_status !== "recorded" || !row.out_unmatched_text) {
        throw new Error("record unmatched text: unknown result");
      }
      return {
        status: "recorded",
        unmatchedText: toUnmatchedText(row.out_unmatched_text as Record<string, unknown>),
      };
    },

    async getUnmatchedText(id) {
      const { data, error } = await supabase
        .from("unmatched_texts")
        .select(unmatchedTextColumns)
        .eq("id", id)
        .maybeSingle();
      if (error) throw safeOperationError("getUnmatchedText", error);
      return data ? toUnmatchedText(data) : null;
    },

    async listPendingUnmatchedTexts(fromNumber) {
      const { data, error } = await supabase
        .from("unmatched_texts")
        .select(unmatchedTextColumns)
        .eq("from_number", fromNumber)
        .eq("outcome", "pending")
        .order("received_at", { ascending: true });
      if (error) throw safeOperationError("listPendingUnmatchedTexts", error);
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
      if (error) throw safeOperationError("updateUnmatchedText", error);
      return Boolean(data);
    },

    async assignUnmatchedTexts({ unmatchedTextId, organizationId, contactName, titles, at }) {
      const { data, error } = await supabase.rpc("desk_assign_unmatched_texts", {
        p_unmatched_text_id: unmatchedTextId,
        p_organization_id: organizationId,
        p_contact_name: contactName,
        p_titles: titles,
        p_at: at,
      });
      if (error) throw safeOperationError("assign unmatched texts", error);
      const row = ((data ?? []) as Array<{
        out_status: string;
        out_saved_contact: boolean;
        out_ticket: Record<string, unknown> | null;
      }>)[0];
      switch (row?.out_status) {
        case "assigned":
          // The RPC returns the new Ticket itself (no read after the commit).
          if (!row.out_ticket) throw new SafeOperationError("assign unmatched texts");
          return {
            status: "assigned",
            ticket: toDeskTicket(row.out_ticket),
            savedContact: row.out_saved_contact,
          };
        case "assigned_already":
          return { status: "already_resolved", outcome: "assigned" };
        case "ignored_already":
          return { status: "already_resolved", outcome: "ignored" };
        case "number_taken":
          return { status: "number_taken" };
        case "not_found":
          return { status: "not_found" };
        default:
          throw new SafeOperationError("assign unmatched texts");
      }
    },

    async claimNotionTaskReset(ticketId, resetPending, revision) {
      const { data, error } = await supabase.rpc("desk_claim_notion_task_reset", {
        p_ticket_id: ticketId,
        p_read_token: resetPending,
        p_read_revision: revision,
      });
      if (error) throw safeOperationError("claimNotionTaskReset", error);
      return (data as string | null) ?? null;
    },

    async finishNotionTaskReset(ticketId, token) {
      // Only the claimed reset; a reopen during the claim asks for another.
      const { data, error } = await supabase.rpc("desk_finish_notion_task_reset", {
        p_ticket_id: ticketId,
        p_token: token,
      });
      if (error) throw safeOperationError("finishNotionTaskReset", error);
      if (data === "finished" || data === "again" || data === "stale") return data;
      throw new SafeOperationError("finishNotionTaskReset");
    },

    async releaseNotionTaskReset(ticketId, token) {
      // The marker stays pending; a reopen during the claim is covered by it.
      const { error } = await supabase
        .from("ticket_notion_tasks")
        .update({ reset_claimed_at: null, reset_requested_again: false })
        .eq("ticket_id", ticketId)
        .eq("reset_pending", token);
      if (error) throw safeOperationError("releaseNotionTaskReset", error);
    },

    async completeTicketFromNotion({ ticketId, expectedRevision, at, note }) {
      const { data, error } = await supabase.rpc("desk_complete_ticket_from_notion", {
        p_ticket_id: ticketId,
        p_expected_revision: expectedRevision,
        p_at: at,
        p_note: note,
      });
      if (error) throw safeOperationError("complete ticket from notion", error);
      const row = ((data ?? []) as Array<{ previous_status: TicketStatus }>)[0];
      return row ? { previousStatus: row.previous_status } : null;
    },

    async listNotionTasksForUnfinishedTickets() {
      const { data, error } = await supabase
        .from("ticket_notion_tasks")
        .select(
          "ticket_id, notion_task_id, notion_status, reset_pending, task_revision, tickets!inner(status, updated_at)",
        )
        .neq("tickets.status", "done");
      if (error) throw safeOperationError("list notion tasks", error);
      return (data ?? []).map((row) => ({
        ...toTicketNotionTask(row),
        // The fence for the Done transition (see the desk's syncNotionTasks).
        ticketRevision: (row.tickets as unknown as { updated_at: string }).updated_at,
      }));
    },
  };
}

/** A follow-up's saved triage (`ticket_follow_ups.triage`), or null when unset or malformed. */
function toFollowUpTriage(value: unknown): FollowUpTriage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const summary = typeof record.summary === "string" ? record.summary : null;
  const flags = Array.isArray(record.flags)
    ? record.flags.filter((flag): flag is string => typeof flag === "string")
    : [];
  return { summary, flags };
}

const followUpSendColumns: Record<TicketFollowUpSend, { attempted: string; delivered: string }> = {
  reply: { attempted: "reply_attempted_at", delivered: "reply_delivered_at" },
  kyle_alert: { attempted: "kyle_alert_attempted_at", delivered: "kyle_alerted_at" },
};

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
    resetPending: (row.reset_pending as string | null) ?? null,
    revision: Number(row.task_revision ?? 0),
  };
}

export const resendMailer: Mailer = {
  async send(email) {
    const { ticket } = email;
    if (email.kind === "reply") {
      await sendTicketReplyEmail({
        to: email.to,
        audience: email.audience,
        ticketId: ticket.id,
        title: ticket.title,
        body: email.body,
      });
      return;
    }
    await sendTicketDoneEmail({
      to: email.to,
      audience: email.audience,
      ticketId: ticket.id,
      title: ticket.title,
    });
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
export async function welcomeContactNumbers(
  phones: string[],
  createDesk: () => Pick<TicketDesk, "welcomeContactNumber"> = createProductionTicketDesk,
): Promise<void> {
  if (phones.length === 0) return;
  let desk: Pick<TicketDesk, "welcomeContactNumber">;
  try {
    desk = createDesk();
  } catch (error) {
    console.error("[ticket-desk] welcome texts failed:", errorSummary(error));
    return;
  }
  // One number's failure never skips the rest.
  for (const phone of phones) {
    try {
      const result = await desk.welcomeContactNumber(phone);
      if (result.status !== "sent") {
        console.info(`[ticket-desk] welcome text ${result.status} for a saved number`);
      }
    } catch (error) {
      console.error("[ticket-desk] welcome text failed:", errorSummary(error));
    }
  }
}
