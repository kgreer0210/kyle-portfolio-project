/**
 * Reads for the admin Inbox: each client's text conversation (every
 * Business-number text to or from that client) and its Pending texts.
 * Admin-only data: call these with the signed-in admin's connection (RLS
 * lets only admins read the conversation tables). Never import this from
 * portal or client code.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { ticketStatusLabels } from "@/lib/crm";
import { safeOperationError } from "@/lib/safeError";
import type { ConversationDeliveryStatus, PendingTextState, SeenTexts } from "@/lib/ticketDesk/ports";
import { textTicketTitle } from "@/lib/ticketDesk/rules";
import type { TicketStatus } from "@/types/crm";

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
  /** Outbound: when its send's outcome was recorded; null while it is going out (or its request died). */
  sendFinishedAt: string | null;
  /** Outbound: Try again was already used on it. */
  retried: boolean;
}

/**
 * A group of the client's texts with some still in no Ticket: what Convert
 * to Ticket and Add to Ticket act on. Answered and archived texts still
 * count, so they can be converted later.
 */
export interface InboxTextGroup {
  id: string;
  /** Its texts in no Ticket yet. */
  textCount: number;
  /** How many of them are still pending; the rest were answered or archived. */
  pendingCount: number;
  /** Whether any of them is still pending (No reply needed applies). */
  pending: boolean;
  /** Convert's default title: the first text's first line. */
  defaultTitle: string;
}

/** One of the client's Tickets, for Add to Ticket's picker. */
export interface InboxTicketOption {
  id: string;
  number: number;
  title: string;
  statusLabel: string;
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
  /**
   * The newest client text shown and how many came up to it. Every action
   * carries it, so none touches a text that arrived after the page loaded.
   * Null when the client has no text.
   */
  seen: SeenTexts | null;
  /** The client's current pending group (No reply needed archives it), if any. */
  pendingGroupId: string | null;
  /**
   * The action bar's group: the current pending group, or else the latest
   * group shown, while any of it is in no Ticket.
   */
  openGroup: InboxTextGroup | null;
  /** Older groups with texts still in no Ticket, newest first: each can be converted or added later. */
  earlierGroups: InboxTextGroup[];
}

/** States a text in no Ticket can be in, and still be converted or added. */
const OPEN_STATES: ReadonlyArray<PendingTextState> = ["pending", "answered", "archived"];

/** PostgREST's default most rows per response; larger reads go page by page. */
const PAGE_SIZE = 1000;

/**
 * Every row a read matches, page by page (`range`), so nothing is cut at
 * the project's row limit. `read` must order by a unique key.
 */
async function readAll<T>(
  read: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await read(from, from + PAGE_SIZE - 1);
    if (error) throw safeOperationError("read Inbox rows", error);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

type OpenTextRow = {
  id: string;
  direction: "in" | "out";
  body: string;
  created_at: string;
  pending_state: PendingTextState | null;
  pending_group_id: string | null;
  ticket_id: string | null;
};

/** Code-unit order, as Postgres compares uuids' text (never locale order). */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Oldest first by the moment in time (not the timestamp's text, whose
 * offset or precision can vary), ties broken by id as the database does.
 */
function byCreatedAt(a: { created_at: string; id: string }, b: { created_at: string; id: string }): number {
  return Date.parse(a.created_at) - Date.parse(b.created_at) || compareIds(a.id, b.id);
}

/**
 * The client's current pending group: the group of its latest still-pending
 * text (`desk_receive_client_text`'s choice), read from every open text,
 * not only the texts shown. Null when nothing is pending.
 */
function currentPendingGroupId(rows: OpenTextRow[]): string | null {
  let latest: OpenTextRow | null = null;
  for (const row of rows) {
    if (row.direction !== "in" || row.pending_state !== "pending" || row.pending_group_id === null) continue;
    if (!latest || byCreatedAt(row, latest) > 0) latest = row;
  }
  return latest?.pending_group_id ?? null;
}

/**
 * The client's groups with texts in no Ticket, read apart from the shown
 * window so a long group's count and first text are whole. The action
 * bar's group is `mainGroupId` (the current pending group, or else the
 * group of the latest grouped text shown); the rest are earlier groups,
 * newest first.
 */
function textGroupsOf(
  rows: OpenTextRow[],
  mainGroupId: string | null,
): { openGroup: InboxTextGroup | null; earlierGroups: InboxTextGroup[] } {
  const open = rows
    .filter(
      (row) =>
        row.direction === "in" &&
        row.ticket_id === null &&
        row.pending_group_id !== null &&
        row.pending_state !== null &&
        OPEN_STATES.includes(row.pending_state),
    )
    .sort(byCreatedAt);
  const groups = new Map<string, { group: InboxTextGroup; last: OpenTextRow }>();
  for (const row of open) {
    const id = row.pending_group_id!;
    const entry = groups.get(id);
    if (entry) {
      entry.group.textCount += 1;
      if (row.pending_state === "pending") entry.group.pendingCount += 1;
      entry.group.pending ||= row.pending_state === "pending";
      entry.last = row;
    } else {
      groups.set(id, {
        group: {
          id,
          textCount: 1,
          pendingCount: row.pending_state === "pending" ? 1 : 0,
          pending: row.pending_state === "pending",
          defaultTitle: textTicketTitle(row.body),
        },
        last: row,
      });
    }
  }
  const newestFirst = [...groups.values()].sort((a, b) => byCreatedAt(b.last, a.last)).map((entry) => entry.group);
  return {
    openGroup: newestFirst.find((group) => group.id === mainGroupId) ?? null,
    earlierGroups: newestFirst.filter((group) => group.id !== mainGroupId),
  };
}

/** The most Tickets Add to Ticket's picker lists (the most recently active). */
export const TICKET_PICKER_LIMIT = 50;

/** The client's Tickets, most recently active first, for Add to Ticket. */
export async function listClientTicketOptions(
  supabase: AdminReader,
  organizationId: string,
): Promise<InboxTicketOption[]> {
  const { data, error } = await supabase
    .from("tickets")
    .select("id, number, title, status")
    .eq("organization_id", organizationId)
    .order("last_activity_at", { ascending: false })
    .limit(TICKET_PICKER_LIMIT);
  if (error) throw safeOperationError("list client Tickets for the Inbox", error);
  return ((data ?? []) as Array<{ id: string; number: number; title: string; status: TicketStatus }>).map(
    (row) => ({
      id: row.id,
      number: row.number,
      title: row.title,
      statusLabel: ticketStatusLabels[row.status] ?? row.status,
    }),
  );
}

/** The most texts a conversation page shows (the latest ones). */
export const CONVERSATION_TEXT_LIMIT = 200;

/**
 * What the page showed, from the window's rows (newest first, in the
 * database's order). Client texts only: an unfinished reply can vanish.
 */
async function seenTextsOf(
  supabase: AdminReader,
  organizationId: string,
  rows: Array<{ id: string; direction: "in" | "out" }>,
): Promise<SeenTexts | null> {
  const shown = rows.filter((row) => row.direction === "in");
  if (rows.length < CONVERSATION_TEXT_LIMIT) {
    return shown[0] ? { throughId: shown[0].id, textCount: shown.length } : null;
  }
  // The window was cut: count the older client texts too.
  const all = await readAll<{ id: string }>((from, to) =>
    supabase
      .from("text_conversation_messages")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("direction", "in")
      .order("created_at")
      .order("id")
      .range(from, to),
  );
  if (shown.length === 0) {
    const newest = all.at(-1);
    return newest ? { throughId: newest.id, textCount: all.length } : null;
  }
  const oldestShown = shown[shown.length - 1].id;
  const older = Math.max(all.findIndex((row) => row.id === oldestShown), 0);
  return { throughId: shown[0].id, textCount: older + shown.length };
}

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/** Every client who has texted, latest text first, with their pending counts. */
export async function listInboxClients(supabase: AdminReader): Promise<InboxClient[]> {
  const [conversations, pending] = await Promise.all([
    readAll<{
      organization_id: string;
      last_message_at: string;
      organizations: { name: string } | Array<{ name: string }> | null;
    }>((from, to) =>
      supabase
        .from("text_conversations")
        .select("organization_id, last_message_at, organizations(name)")
        .order("last_message_at", { ascending: false })
        .order("organization_id")
        .range(from, to),
    ),
    readAll<{ organization_id: string }>((from, to) =>
      supabase
        .from("text_conversation_messages")
        .select("organization_id")
        .eq("pending_state", "pending")
        .order("id")
        .range(from, to),
    ),
  ]);

  const counts = new Map<string, number>();
  for (const row of pending) {
    counts.set(row.organization_id, (counts.get(row.organization_id) ?? 0) + 1);
  }
  return conversations.map((row) => ({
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
  const [organization, texts, phones, openTexts, latestFromClient] = await Promise.all([
    supabase.from("organizations").select("id, name").eq("id", organizationId).maybeSingle(),
    supabase
      .from("text_conversation_messages")
      .select(
        "id, direction, body, from_number, created_at, pending_state, pending_group_id, ticket_id, tickets(number), delivery_status, delivery_error_code, send_finished_at, retry_of_id",
      )
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      // Ties broken as the database does (`order by created_at desc, id desc`).
      .order("id", { ascending: false })
      .limit(CONVERSATION_TEXT_LIMIT),
    supabase
      .from("contact_phone_numbers")
      .select("phone_e164, contact_name")
      .eq("organization_id", organizationId),
    // Texts in no Ticket, whole, apart from the shown window: group counts and titles.
    readAll<OpenTextRow>((from, to) =>
      supabase
        .from("text_conversation_messages")
        .select("id, direction, body, created_at, pending_state, pending_group_id, ticket_id")
        .eq("organization_id", organizationId)
        .eq("direction", "in")
        .is("ticket_id", null)
        .in("pending_state", OPEN_STATES)
        .order("created_at")
        .order("id")
        .range(from, to),
    ),
    // Where a quick reply goes: the number that last texted, read apart from
    // the shown window, picked as desk_start_conversation_reply picks it.
    supabase
      .from("text_conversation_messages")
      .select("from_number")
      .eq("organization_id", organizationId)
      .eq("direction", "in")
      .not("from_number", "is", null)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (organization.error) throw safeOperationError("load the Inbox client", organization.error);
  if (latestFromClient.error) throw safeOperationError("load the Inbox reply number", latestFromClient.error);
  if (texts.error) throw safeOperationError("load Inbox texts", texts.error);
  if (phones.error) throw safeOperationError("load the client's numbers", phones.error);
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
    send_finished_at: string | null;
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
        sendFinishedAt: row.send_finished_at ?? null,
        retried: retried.has(row.id),
      };
    })
    .reverse();
  const lastFromNumber = (latestFromClient.data as { from_number: string } | null)?.from_number ?? null;
  const replyNumber = lastFromNumber && contacts.has(lastFromNumber) ? lastFromNumber : null;
  // A still-pending group is always the action bar's (with No reply needed),
  // even when it is older than the texts shown or than a newer answered group.
  const pendingGroupId = currentPendingGroupId(openTexts);
  return {
    organizationId,
    organizationName: (organization.data as { name: string }).name,
    texts: oldestFirst,
    replyNumber,
    seen: await seenTextsOf(supabase, organizationId, rows),
    pendingGroupId,
    ...textGroupsOf(
      openTexts,
      pendingGroupId ?? oldestFirst.findLast((text) => text.pendingGroupId !== null)?.pendingGroupId ?? null,
    ),
  };
}

/** How many Pending texts wait, across every client (the admin nav's badge). */
export async function countPendingTexts(supabase: AdminReader): Promise<number> {
  const { count, error } = await supabase
    .from("text_conversation_messages")
    .select("id", { count: "exact", head: true })
    .eq("pending_state", "pending");
  if (error) throw safeOperationError("count Pending texts", error);
  return count ?? 0;
}
