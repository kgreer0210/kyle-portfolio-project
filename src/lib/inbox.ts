/**
 * Reads for the admin Inbox: each client's text conversation (every
 * Business-number text to or from that client) and its Pending texts.
 * Admin-only data: call these with the signed-in admin's connection (RLS
 * lets only admins read the conversation tables). Never import this from
 * portal or client code.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ConversationDeliveryStatus, PendingTextState } from "@/lib/ticketDesk/ports";

/** The signed-in admin's connection (`requireAdminUser().supabase`). */
type AdminReader = SupabaseClient;

/** One client in the Inbox list. */
export interface InboxClient {
  organizationId: string;
  organizationName: string;
  lastMessageAt: string;
  pendingCount: number;
}

/** One text in a client's conversation. */
export interface InboxText {
  id: string;
  direction: "in" | "out";
  body: string;
  fromNumber: string | null;
  /** The saved contact's name for `fromNumber`, when it is still saved to this client. */
  contactName: string | null;
  createdAt: string;
  pendingState: PendingTextState | null;
  pendingGroupId: string | null;
  /** The Ticket it belongs to, if any. */
  ticket: { id: string; number: number } | null;
  /** Outbound: Twilio's latest status, or `email_fallback` (a Ticket reply emailed instead). */
  deliveryStatus: ConversationDeliveryStatus | null;
  /** Twilio's error code on a failed or undelivered text. */
  deliveryErrorCode: string | null;
  /** Outbound: Try again was already used on it. */
  retried: boolean;
}

export interface InboxConversation {
  organizationId: string;
  organizationName: string;
  texts: InboxText[];
  /**
   * Where a quick reply goes: the number that last texted, if it is still
   * saved to this client. The desk checks again (and opt-out, texting-off)
   * when it sends.
   */
  replyNumber: string | null;
  /** The client's current pending group (No reply needed archives it), if any. */
  pendingGroupId: string | null;
}

/** The most texts a conversation page shows (the latest ones). */
export const CONVERSATION_TEXT_LIMIT = 200;

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/** Clients who have texted, latest text first, with their pending counts. */
export async function listInboxClients(supabase: AdminReader): Promise<InboxClient[]> {
  const [conversations, pending] = await Promise.all([
    supabase
      .from("text_conversations")
      .select("organization_id, last_message_at, organizations(name)")
      .order("last_message_at", { ascending: false })
      .limit(200),
    supabase.from("text_conversation_messages").select("organization_id").eq("pending_state", "pending"),
  ]);
  if (conversations.error) throw conversations.error;
  if (pending.error) throw pending.error;

  const counts = new Map<string, number>();
  for (const row of (pending.data ?? []) as Array<{ organization_id: string }>) {
    counts.set(row.organization_id, (counts.get(row.organization_id) ?? 0) + 1);
  }
  return (
    (conversations.data ?? []) as Array<{
      organization_id: string;
      last_message_at: string;
      organizations: { name: string } | Array<{ name: string }> | null;
    }>
  ).map((row) => ({
    organizationId: row.organization_id,
    organizationName: one(row.organizations)?.name ?? "Unknown client",
    lastMessageAt: row.last_message_at,
    pendingCount: counts.get(row.organization_id) ?? 0,
  }));
}

/**
 * One client's conversation, oldest text first (the latest
 * `CONVERSATION_TEXT_LIMIT`). Null when there is no such client.
 */
export async function loadInboxConversation(
  supabase: AdminReader,
  organizationId: string,
): Promise<InboxConversation | null> {
  const [organization, texts, phones] = await Promise.all([
    supabase.from("organizations").select("id, name").eq("id", organizationId).maybeSingle(),
    supabase
      .from("text_conversation_messages")
      .select(
        "id, direction, body, from_number, created_at, pending_state, pending_group_id, ticket_id, tickets(number), delivery_status, delivery_error_code, retry_of_id",
      )
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(CONVERSATION_TEXT_LIMIT),
    supabase
      .from("contact_phone_numbers")
      .select("phone_e164, contact_name")
      .eq("organization_id", organizationId),
  ]);
  if (organization.error) throw organization.error;
  if (texts.error) throw texts.error;
  if (phones.error) throw phones.error;
  if (!organization.data) return null;

  const contacts = new Map(
    ((phones.data ?? []) as Array<{ phone_e164: string; contact_name: string }>).map((row) => [
      row.phone_e164,
      row.contact_name,
    ]),
  );

  const rows = (texts.data ?? []) as Array<{
    id: string;
    direction: "in" | "out";
    body: string;
    from_number: string | null;
    created_at: string;
    pending_state: PendingTextState | null;
    pending_group_id: string | null;
    ticket_id: string | null;
    tickets: { number: number } | Array<{ number: number }> | null;
    delivery_status: ConversationDeliveryStatus | null;
    delivery_error_code: string | null;
    retry_of_id: string | null;
  }>;
  // Texts already retried. A retry is always newer than its text, so it is
  // in the loaded window whenever the text is.
  const retried = new Set(rows.flatMap((row) => (row.retry_of_id ? [row.retry_of_id] : [])));
  const oldestFirst: InboxText[] = rows
    .map((row) => {
      const ticket = one(row.tickets);
      return {
        id: row.id,
        direction: row.direction,
        body: row.body,
        fromNumber: row.from_number,
        contactName: row.from_number ? (contacts.get(row.from_number) ?? null) : null,
        createdAt: row.created_at,
        pendingState: row.pending_state,
        pendingGroupId: row.pending_group_id,
        ticket: row.ticket_id && ticket ? { id: row.ticket_id, number: ticket.number } : null,
        deliveryStatus: row.delivery_status,
        deliveryErrorCode: row.delivery_error_code,
        retried: retried.has(row.id),
      };
    })
    .reverse();
  const lastFromClient = oldestFirst.findLast((text) => text.direction === "in" && text.fromNumber);
  const replyNumber =
    lastFromClient?.fromNumber && contacts.has(lastFromClient.fromNumber) ? lastFromClient.fromNumber : null;
  return {
    organizationId,
    organizationName: (organization.data as { name: string }).name,
    texts: oldestFirst,
    replyNumber,
    pendingGroupId: oldestFirst.findLast((text) => text.pendingState === "pending")?.pendingGroupId ?? null,
  };
}

/** How many Pending texts wait, across every client (the admin nav's badge). */
export async function countPendingTexts(supabase: AdminReader): Promise<number> {
  const { count, error } = await supabase
    .from("text_conversation_messages")
    .select("id", { count: "exact", head: true })
    .eq("pending_state", "pending");
  if (error) throw error;
  return count ?? 0;
}
