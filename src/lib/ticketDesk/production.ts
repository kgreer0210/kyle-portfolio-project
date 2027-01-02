/**
 * Production adapters for the ticket desk's ports: Supabase (service role),
 * Resend, Twilio (SMS, disabled by default), Notion, the OpenRouter triage,
 * and the system clock. Server-only: never import this from client components.
 */
import { SMS_BUSINESS_NUMBER_E164 } from "@/data/contact";
import { getAdminNotificationEmails, getSiteUrl } from "@/lib/crm";
import {
  listClientContactEmails,
  sendTicketDoneEmail,
  sendTicketReplyEmail,
} from "@/lib/crm-notifications";
import { createNotionTasks, getNotionConfig } from "@/lib/notionTasks";
import { createRelayFallback } from "@/lib/relayFallback";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { uploadTicketAttachments } from "@/lib/ticket-attachments";
import { errorSummary, SafeOperationError, safeOperationError } from "@/lib/safeError";
import { createTicketDesk, type TicketDesk } from "@/lib/ticketDesk/desk";
import type {
  ClaimSendState,
  Clock,
  ConversationMessage,
  DeskMessage,
  DeskTicket,
  Mailer,
  NotionTaskStatus,
  RelayDelivery,
  RelayDeliveryState,
  TextContact,
  TicketFollowUp,
  FollowUpTriage,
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

/** A claim's `out_send_state`, or null if it isn't one (see `ClaimSendState`). */
function claimSendState(value: string | null | undefined): ClaimSendState | null {
  return value === "sent" || value === "in_flight" || value === "unknown" ? value : null;
}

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

function toRelayDelivery(row: Record<string, unknown>): RelayDelivery {
  const id = (column: string) => (row[column] as string | null) ?? undefined;
  const conversationMessageId = id("conversation_message_id");
  const unmatchedTextId = id("unmatched_text_id");
  const bankDocumentId = id("bank_document_id");
  return {
    id: row.id as string,
    alert: {
      ticketId: id("ticket_id") ?? null,
      messageId: id("message_id") ?? null,
      ...(conversationMessageId ? { conversationMessageId } : {}),
      ...(unmatchedTextId ? { unmatchedTextId } : {}),
      ...(bankDocumentId ? { bankDocumentId } : {}),
      body: row.body as string,
    },
    state: row.state as RelayDeliveryState,
    attempts: Number(row.attempts),
    createdAt: row.created_at as string,
  };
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
      if (options?.expectedTriageFields) {
        const { priority, category } = options.expectedTriageFields;
        query = query.eq("priority", priority);
        query = category === null ? query.is("category", null) : query.eq("category", category);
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

    async receiveClientTextIntake({ claim, organizationId, toNumber, body }) {
      const { data, error } = await supabase.rpc("desk_receive_client_text", {
        p_provider_message_id: claim.providerMessageId,
        p_from_number: claim.fromNumber,
        p_to_number: toNumber,
        p_received_at: claim.receivedAt,
        p_organization_id: organizationId,
        p_body: body,
      });
      if (error) throw safeOperationError("receive client text", error);
      // The RPC returns the joined Ticket itself: a separate read could fail
      // after the commit, and the retry would then be a duplicate that skips
      // Kyle's alert.
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_ticket?: Record<string, unknown> | null;
          out_previous_status?: TicketStatus | null;
          out_message_id?: string | null;
          out_conversation_message_id?: string | null;
          out_pending_group_id?: string | null;
        }>
      )[0];
      if (
        row?.out_status === "joined" &&
        row.out_ticket &&
        row.out_previous_status &&
        row.out_message_id &&
        row.out_conversation_message_id
      ) {
        return {
          status: "joined",
          ticket: toDeskTicket(row.out_ticket),
          previousStatus: row.out_previous_status,
          messageId: row.out_message_id,
          conversationMessageId: row.out_conversation_message_id,
        };
      }
      if (row?.out_status === "pending" && row.out_conversation_message_id && row.out_pending_group_id) {
        return {
          status: "pending",
          conversationMessageId: row.out_conversation_message_id,
          pendingGroupId: row.out_pending_group_id,
        };
      }
      if (row?.out_status === "duplicate") return { status: "duplicate" };
      if (row?.out_status === "rerouted") return { status: "rerouted" };
      throw safeOperationError("receive client text", null);
    },

    async startConversationReply({ organizationId, requestId, body, authorId, expectedTo, fromNumber, at }) {
      const { data, error } = await supabase.rpc("desk_start_conversation_reply", {
        p_organization_id: organizationId,
        p_request_id: requestId,
        p_body: body,
        p_author_id: authorId,
        p_at: at,
        p_expected_to: expectedTo,
        p_from_number: fromNumber,
      });
      if (error) throw safeOperationError("start conversation reply", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_conversation_message_id?: string | null;
          out_to_number?: string | null;
          out_provider_message_id?: string | null;
          out_send_state?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "claimed":
          if (row.out_conversation_message_id && row.out_to_number) {
            return { status: "claimed", conversationMessageId: row.out_conversation_message_id, to: row.out_to_number };
          }
          break;
        case "duplicate": {
          const sendState = claimSendState(row.out_send_state);
          if (row.out_conversation_message_id && sendState) {
            return {
              status: "duplicate",
              conversationMessageId: row.out_conversation_message_id,
              to: row.out_to_number ?? null,
              providerMessageId: row.out_provider_message_id ?? null,
              sendState,
            };
          }
          break;
        }
        case "conflict":
          return { status: "conflict" };
        case "number_changed":
          if (row.out_to_number) return { status: "number_changed", to: row.out_to_number };
          break;
        case "no_number":
          return { status: "no_number" };
        case "opted_out":
        case "texting_off":
          if (row.out_to_number) return { status: row.out_status, to: row.out_to_number };
          break;
      }
      throw safeOperationError("start conversation reply", null);
    },

    async finishConversationReply({ conversationMessageId, outcome, providerMessageId, at }) {
      const { error } = await supabase.rpc("desk_finish_conversation_reply", {
        p_conversation_message_id: conversationMessageId,
        p_outcome: outcome,
        p_provider_message_id: providerMessageId,
        p_at: at,
      });
      if (error) throw safeOperationError("finish conversation reply", error);
    },

    async recordTicketReplyText(input) {
      const { error } = await supabase.rpc("desk_record_ticket_reply_text", {
        p_outbound_id: input.outboundId,
        p_provider_message_id: input.providerMessageId,
        p_ticket_id: input.ticketId,
        p_ticket_message_id: input.ticketMessageId,
        p_organization_id: input.organizationId,
        p_body: input.body,
        p_author_id: input.authorId,
        p_at: input.at,
        p_from_number: input.fromNumber,
      });
      if (error) throw safeOperationError("record ticket reply text", error);
    },

    async recordTicketReplyEmailFallback(input) {
      const { error } = await supabase.rpc("desk_record_ticket_reply_email_fallback", {
        p_ticket_id: input.ticketId,
        p_ticket_message_id: input.ticketMessageId,
        p_organization_id: input.organizationId,
        p_body: input.body,
        p_author_id: input.authorId,
        p_at: input.at,
      });
      if (error) throw safeOperationError("record ticket reply email fallback", error);
    },

    async applyTextDeliveryStatus({ providerMessageId, status, errorCode, at }) {
      const { data, error } = await supabase.rpc("desk_record_text_delivery", {
        p_provider_message_id: providerMessageId,
        p_status: status,
        p_error_code: errorCode,
        p_at: at,
      });
      if (error) throw safeOperationError("record text delivery", error);
      if (data === "applied" || data === "stale" || data === "staged") return data;
      throw safeOperationError("record text delivery", null);
    },

    async deleteStagedTextDeliveriesBefore(cutoff) {
      const { count, error } = await supabase
        .from("text_delivery_early_statuses")
        .delete({ count: "exact" })
        .lt("created_at", cutoff);
      if (error) throw safeOperationError("delete staged text deliveries", error);
      return count ?? 0;
    },

    async startTextRetry({ organizationId, conversationMessageId, authorId, fromNumber, at }) {
      const { data, error } = await supabase.rpc("desk_start_text_retry", {
        p_organization_id: organizationId,
        p_conversation_message_id: conversationMessageId,
        p_author_id: authorId,
        p_at: at,
        p_from_number: fromNumber,
      });
      if (error) throw safeOperationError("start text retry", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_conversation_message_id?: string | null;
          out_to_number?: string | null;
          out_body?: string | null;
          out_send_state?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "claimed":
          if (row.out_conversation_message_id && row.out_to_number && row.out_body != null) {
            return {
              status: "claimed",
              conversationMessageId: row.out_conversation_message_id,
              to: row.out_to_number,
              body: row.out_body,
            };
          }
          break;
        case "duplicate": {
          const sendState = claimSendState(row.out_send_state);
          if (row.out_conversation_message_id && sendState) {
            return { status: "duplicate", conversationMessageId: row.out_conversation_message_id, sendState };
          }
          break;
        }
        case "not_found":
        case "not_failed":
        case "no_number":
          return { status: row.out_status };
        case "opted_out":
        case "texting_off":
          if (row.out_to_number) return { status: row.out_status, to: row.out_to_number };
          break;
      }
      throw safeOperationError("start text retry", null);
    },

    async confirmConversationText({ conversationMessageId, organizationId }) {
      const { data, error } = await supabase.rpc("desk_confirm_conversation_text", {
        p_conversation_message_id: conversationMessageId,
        p_organization_id: organizationId,
      });
      if (error) throw safeOperationError("confirm conversation text", error);
      const row = ((data ?? []) as Array<{ out_status: string; out_to_number: string | null }>)[0];
      switch (row?.out_status) {
        case "confirmed":
          if (!row.out_to_number) break;
          return { status: "confirmed", to: row.out_to_number };
        case "no_number":
        case "texting_off":
        case "opted_out":
        case "not_found":
        case "not_retryable":
          return { status: row.out_status };
      }
      throw safeOperationError("confirm conversation text", null);
    },

    async archivePendingGroup({ organizationId, pendingGroupId }) {
      const { data, error } = await supabase.rpc("desk_archive_pending_group", {
        p_organization_id: organizationId,
        p_pending_group_id: pendingGroupId,
      });
      if (error) throw safeOperationError("archive pending group", error);
      if (data === "archived" || data === "already_handled" || data === "not_found") return data;
      throw safeOperationError("archive pending group", null);
    },

    async listPendingGroupTexts({ organizationId, pendingGroupId }) {
      const { data, error } = await supabase
        .from("text_conversation_messages")
        .select(conversationMessageColumns)
        .eq("organization_id", organizationId)
        .eq("pending_group_id", pendingGroupId)
        .eq("direction", "in")
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });
      if (error) throw safeOperationError("list pending group texts", error);
      return (data ?? []).map((row) => toConversationMessage(row as Record<string, unknown>));
    },

    async convertPendingGroup({ organizationId, pendingGroupId, title, at }) {
      const { data, error } = await supabase.rpc("desk_convert_pending_texts", {
        p_organization_id: organizationId,
        p_pending_group_id: pendingGroupId,
        p_title: title,
        p_at: at,
      });
      if (error) throw safeOperationError("convert pending texts", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_ticket?: Record<string, unknown> | null;
          out_ticket_id?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "converted":
          // The RPC returns the new Ticket itself (no read after the commit).
          if (row.out_ticket) return { status: "converted", ticket: toDeskTicket(row.out_ticket) };
          break;
        case "already_in_ticket":
          if (row.out_ticket_id) return { status: "already_in_ticket", ticketId: row.out_ticket_id };
          break;
        case "not_found":
          return { status: "not_found" };
      }
      throw safeOperationError("convert pending texts", null);
    },

    async attachPendingGroup({ organizationId, pendingGroupId, ticketId, at }) {
      const { data, error } = await supabase.rpc("desk_attach_pending_texts", {
        p_organization_id: organizationId,
        p_pending_group_id: pendingGroupId,
        p_ticket_id: ticketId,
        p_at: at,
      });
      if (error) throw safeOperationError("attach pending texts", error);
      const row = (
        (data ?? []) as Array<{
          out_status: string;
          out_ticket?: Record<string, unknown> | null;
          out_previous_status?: TicketStatus | null;
          out_ticket_id?: string | null;
        }>
      )[0];
      switch (row?.out_status) {
        case "attached":
          if (row.out_ticket && row.out_previous_status) {
            return {
              status: "attached",
              ticket: toDeskTicket(row.out_ticket),
              previousStatus: row.out_previous_status,
            };
          }
          break;
        case "already_in_ticket":
          if (row.out_ticket_id) return { status: "already_in_ticket", ticketId: row.out_ticket_id };
          break;
        case "not_found":
          return { status: "not_found" };
        case "ticket_not_found":
          return { status: "ticket_not_found" };
      }
      throw safeOperationError("attach pending texts", null);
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

    async claimKylePhoneText(claim) {
      // The claim alone, linked to nothing: a retried webhook hits the
      // unique MessageSid and answers nothing twice.
      const { error } = await supabase.from("inbound_texts").insert({
        provider_message_id: claim.providerMessageId,
        from_number: claim.fromNumber,
        received_at: claim.receivedAt,
      });
      if (!error) return true;
      if (error.code === "23505") return false;
      throw safeOperationError("claim Kyle's phone text", error);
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
        welcomePhone: (row.welcome_phone as string | null) ?? null,
        triage: toFollowUpTriage(row.triage),
        kyleAlert:
          row.kyle_alerted_at != null ? "settled" : row.kyle_alert_attempted_at != null ? "attempted" : "owed",
      };
    },

    async listConvertedTexts(ticketId) {
      // The order `desk_convert_pending_texts` moved them in.
      const { data, error } = await supabase
        .from("text_conversation_messages")
        .select("body")
        .eq("ticket_id", ticketId)
        .eq("pending_state", "converted")
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });
      if (error) throw safeOperationError("list converted texts", error);
      return (data ?? []).map((row) => row.body as string);
    },

    async saveTicketFollowUpTriage(ticketId, triage) {
      const { error } = await supabase
        .from("ticket_follow_ups")
        .update({ triage: { summary: triage.summary, flags: triage.flags } })
        .eq("ticket_id", ticketId);
      if (error) throw safeOperationError("saveTicketFollowUpTriage", error);
    },

    async startTicketFollowUpAlert(ticketId) {
      const { data, error } = await supabase
        .from("ticket_follow_ups")
        .update({ kyle_alert_attempted_at: new Date().toISOString() })
        .eq("ticket_id", ticketId)
        .is("kyle_alert_attempted_at", null)
        .is("kyle_alerted_at", null)
        .select("ticket_id")
        .maybeSingle();
      if (error) throw safeOperationError("startTicketFollowUpAlert", error);
      return Boolean(data);
    },

    async settleTicketFollowUpAlert(ticketId, outcome) {
      const { error } = await supabase
        .from("ticket_follow_ups")
        .update(outcome === "settled" ? { kyle_alerted_at: new Date().toISOString() } : { kyle_alert_attempted_at: null })
        .eq("ticket_id", ticketId)
        .is("kyle_alerted_at", null);
      if (error) throw safeOperationError("settleTicketFollowUpAlert", error);
    },

    async hasNewTicketAlert(ticketId) {
      const { data, error } = await supabase
        .from("relay_alerts")
        .select("id")
        .eq("ticket_id", ticketId)
        .is("message_id", null)
        .or("provider_message_id.not.is.null,pending.is.true")
        .limit(1);
      if (error) throw safeOperationError("hasNewTicketAlert", error);
      return (data ?? []).length > 0;
    },

    async getNewTicketTriageContext(ticket) {
      const [organization, files] = await Promise.all([
        supabase.from("organizations").select("billing_type").eq("id", ticket.organizationId).maybeSingle(),
        supabase
          .from("ticket_attachments")
          .select("file_name")
          .eq("ticket_id", ticket.id)
          .eq("visibility", "public")
          .is("message_id", null)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true }),
      ]);
      const error = organization.error ?? files.error;
      if (error) throw safeOperationError("getNewTicketTriageContext", error);
      return {
        billingType: (organization.data?.billing_type as BillingType | null) ?? null,
        attachmentNames: (files.data ?? []).map((row) => row.file_name as string),
      };
    },

    async listUnfinishedTicketFollowUps(withinDays) {
      const now = Date.now();
      const leaseCutoff = new Date(now - 10 * 60 * 1000).toISOString();
      const createdCutoff = new Date(now - withinDays * 24 * 60 * 60 * 1000).toISOString();
      const { data, error } = await supabase
        .from("ticket_follow_ups")
        .select("ticket_id")
        // A `split` (the retired Relay `#new`) is never resumed.
        .in("kind", ["assignment", "convert", "new_ticket"])
        .is("done_at", null)
        .gte("created_at", createdCutoff)
        .or(`claimed_at.is.null,claimed_at.lt.${leaseCutoff}`)
        .order("created_at", { ascending: true })
        .limit(50);
      if (error) throw safeOperationError("listUnfinishedTicketFollowUps", error);
      return (data ?? []).map((row) => row.ticket_id as string);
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
          conversation_message_id: alert.conversationMessageId ?? null,
          bank_document_id: alert.bankDocumentId ?? null,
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

    async startRelayDelivery(alert, at) {
      const { data, error } = await supabase.rpc("desk_start_relay_delivery", {
        p_ticket_id: alert.ticketId,
        p_message_id: alert.messageId,
        p_conversation_message_id: alert.conversationMessageId ?? null,
        p_unmatched_text_id: alert.unmatchedTextId ?? null,
        p_bank_document_id: alert.bankDocumentId ?? null,
        p_body: alert.body,
        p_at: at,
      });
      if (error || !data) throw safeOperationError("startRelayDelivery", error);
      const row = data as Record<string, unknown>;
      return { claimed: row.claimed === true, delivery: toRelayDelivery(row) };
    },

    async claimRelayDelivery(deliveryId, at) {
      const { data, error } = await supabase.rpc("desk_claim_relay_delivery", { p_id: deliveryId, p_at: at });
      if (error) throw safeOperationError("claimRelayDelivery", error);
      return data ? toRelayDelivery(data as Record<string, unknown>) : null;
    },

    async finishRelayDelivery({ id, attempts }, outcome, at) {
      const { error } = await supabase
        .from("relay_alert_deliveries")
        .update({
          state: outcome.state,
          delivered_via: outcome.state === "delivered" ? outcome.via : null,
          updated_at: at,
        })
        .eq("id", id)
        .eq("attempts", attempts)
        .eq("state", "sending");
      if (error) throw safeOperationError("finishRelayDelivery", error);
    },

    async listOwedRelayDeliveries(createdAfter, limit) {
      const { data, error } = await supabase
        .from("relay_alert_deliveries")
        .select("*")
        .eq("state", "owed")
        .gte("created_at", createdAfter)
        .order("created_at", { ascending: true })
        .limit(limit);
      if (error) throw safeOperationError("listOwedRelayDeliveries", error);
      return (data ?? []).map((row) => toRelayDelivery(row));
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

    async assignUnmatchedTexts({ unmatchedTextId, organizationId, contactName, at }) {
      const { data, error } = await supabase.rpc("desk_assign_unmatched_texts_to_conversation", {
        p_unmatched_text_id: unmatchedTextId,
        p_organization_id: organizationId,
        p_contact_name: contactName,
        p_at: at,
      });
      if (error) throw safeOperationError("assign unmatched texts", error);
      const row = ((data ?? []) as Array<{
        out_status: string;
        out_saved_contact: boolean;
        out_moved: number;
        out_pending_group_id: string | null;
      }>)[0];
      switch (row?.out_status) {
        case "assigned":
          if (!row.out_pending_group_id) throw new SafeOperationError("assign unmatched texts");
          return {
            status: "assigned",
            savedContact: row.out_saved_contact,
            moved: row.out_moved,
            pendingGroupId: row.out_pending_group_id,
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

const conversationMessageColumns =
  "id, conversation_id, organization_id, direction, body, from_number, to_number, provider_message_id, delivery_status, delivery_status_at, delivery_error_code, pending_state, pending_group_id, ticket_id, ticket_message_id, author_id, retry_of_id, created_at";

function toConversationMessage(row: Record<string, unknown>): ConversationMessage {
  const text = (key: string) => (row[key] as string | null) ?? null;
  return {
    id: row.id as string,
    conversationId: row.conversation_id as string,
    organizationId: row.organization_id as string,
    direction: row.direction as ConversationMessage["direction"],
    body: row.body as string,
    fromNumber: text("from_number"),
    toNumber: text("to_number"),
    providerMessageId: text("provider_message_id"),
    deliveryStatus: text("delivery_status") as ConversationMessage["deliveryStatus"],
    deliveryStatusAt: text("delivery_status_at"),
    deliveryErrorCode: text("delivery_error_code"),
    pendingState: text("pending_state") as ConversationMessage["pendingState"],
    pendingGroupId: text("pending_group_id"),
    ticketId: text("ticket_id"),
    ticketMessageId: text("ticket_message_id"),
    authorId: text("author_id"),
    retryOfId: text("retry_of_id"),
    createdAt: row.created_at as string,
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
    async analyze({ ticket, description, billingType, attachmentNames }, abortSignal) {
      const triage = await triageTicket({
        type: ticket.type,
        title: ticket.title,
        description: description ?? ticket.description,
        clientPriority: ticket.priority,
        clientCategory: ticket.category,
        organizationName: ticket.organizationName,
        billingType,
        attachmentNames,
      }, abortSignal);
      if (triage === null || triage === "failed") return triage;
      return { triage, hasScope: false };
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
    relayFallback: createRelayFallback(),
    notion: createNotionTasks(getNotionConfig(), { siteUrl: getSiteUrl() }),
    triage: createOpenRouterTriage(),
    clock: systemClock,
    config: {
      adminEmails: getAdminNotificationEmails(),
      kylePersonalPhone: twilio?.kylePersonalPhone ?? null,
      siteUrl: getSiteUrl(),
      businessNumber: twilio?.businessNumber ?? SMS_BUSINESS_NUMBER_E164,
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
