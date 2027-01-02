/**
 * Loads a Ticket's chat timeline for one audience (server only).
 *
 * - `admin`: pass the signed-in admin's connection
 *   (`requireAdminUser().supabase`). Reads every message and attachment,
 *   and the Ticket's texts in `text_conversation_messages` (admin-only by
 *   RLS) for delivery status and where a reply would be texted, and
 *   `ticket_deliveries` (admin-only by RLS) for replies that weren't delivered.
 * - `client` (the portal, #191): pass the client's own connection, after
 *   checking the Ticket is theirs. Only public messages and attachments are
 *   queried, the conversation tables never are, and author names come from
 *   `resolveTicketAuthors` (names only, never emails).
 *
 * What the audience may not see is never read, not just left out.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ChatTimelineItem } from "@/components/crm/chat/types";
import { formatFileSize } from "@/lib/crm";
import { listClientContactEmails } from "@/lib/crm-notifications";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { createSignedAttachmentUrls } from "@/lib/ticket-attachments";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { resolveTicketAuthors, textMessageAuthorName } from "@/lib/ticket-authors";
import {
  replyAttachmentWarning,
  ticketChatTimeline,
  ticketReplyDestination,
  type TicketChatAudience,
  type TicketChatDeliveryRow,
  type TicketChatMessageRow,
  type TicketChatTextRow,
} from "@/lib/ticketChat";
import type { ConversationDeliveryStatus, DeliveryFailure, DeliveryStatus } from "@/lib/ticketDesk/ports";
import type { TicketChannel, TicketMessageVisibility } from "@/types/crm";

/** The Ticket's fields the chat needs (`select("*")`; the caller has the rest). */
export interface TicketChatTicket {
  id: string;
  organization_id: string;
  channel: TicketChannel;
  description: string;
  created_at: string;
  created_by: string | null;
}

export interface TicketChat {
  items: ChatTimelineItem[];
  /** Admin only: where a public reply goes. Null for the client. */
  destination: (ReturnType<typeof ticketReplyDestination> & { attachmentWarning?: string }) | null;
}

type Profile = { full_name?: string | null; email?: string | null; role?: string | null } | null;

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export async function loadTicketChat(
  supabase: SupabaseClient,
  ticket: TicketChatTicket,
  options: { audience: TicketChatAudience; now?: Date },
): Promise<TicketChat> {
  const admin = options.audience === "admin";

  let messagesQuery = supabase
    .from("ticket_messages")
    .select(
      admin
        ? "id, body, visibility, is_system, channel, created_at, author_id, profiles:author_id(full_name, email, role)"
        : "id, body, visibility, is_system, channel, created_at, author_id",
    )
    .eq("ticket_id", ticket.id);
  if (!admin) messagesQuery = messagesQuery.eq("visibility", "public");

  let attachmentsQuery = supabase
    .from("ticket_attachments")
    .select("id, storage_path, file_name, file_size, message_id, visibility")
    .eq("ticket_id", ticket.id);
  if (!admin) attachmentsQuery = attachmentsQuery.eq("visibility", "public");

  const [messages, attachments, texts, opener, deliveries] = await Promise.all([
    messagesQuery.order("created_at", { ascending: true }),
    attachmentsQuery.order("created_at", { ascending: true }),
    admin
      ? supabase
          .from("text_conversation_messages")
          .select(
            "id, ticket_message_id, direction, body, created_at, delivery_status, delivery_error_code, send_finished_at, retry_of_id",
          )
          .eq("ticket_id", ticket.id)
          .order("created_at", { ascending: true })
      : Promise.resolve({ data: [], error: null }),
    ticket.created_by
      ? resolveTicketAuthors([ticket.created_by]).then((authors) => authors.get(ticket.created_by!) ?? null)
      : Promise.resolve(null),
    admin
      ? supabase
          .from("ticket_deliveries")
          .select("message_id, status, failure, emailed_audiences, updated_at")
          .eq("ticket_id", ticket.id)
          .eq("kind", "reply")
          .in("status", ["failed", "uncertain", "sending"])
      : Promise.resolve({ data: [], error: null }),
  ]);

  // An empty thread must never pass for "no replies yet": fail loudly,
  // with only the error's code (its message can echo a number or a text).
  if (messages.error) throw safeOperationError("load the Ticket's messages", messages.error);
  // Summaries only: a raw Supabase error can echo a phone number or a text.
  if (attachments.error) console.error("Ticket chat attachments error:", errorSummary(attachments.error));
  if (texts.error) console.error("Ticket chat texts error:", errorSummary(texts.error));
  if (deliveries.error) console.error("Ticket chat deliveries error:", errorSummary(deliveries.error));

  const messageRows = (messages.data ?? []) as unknown as Array<{
    id: string;
    body: string;
    visibility: TicketMessageVisibility;
    is_system: boolean | null;
    channel: TicketChannel;
    created_at: string;
    author_id: string | null;
    profiles?: Profile | Profile[];
  }>;

  // Client: names and sides from the service-role lookup (names only).
  const authors = admin ? null : await resolveTicketAuthors(messageRows.map((row) => row.author_id));

  const rows: TicketChatMessageRow[] = messageRows.map((row) => {
    const profile = admin ? one(row.profiles) : null;
    const author = row.author_id ? authors?.get(row.author_id) : undefined;
    const byKyle = admin ? profile?.role === "admin" : Boolean(author?.isAdmin);
    let authorLabel: string | null;
    if (admin) authorLabel = profile?.full_name || profile?.email || null;
    else authorLabel = author?.name ?? null;
    if (!authorLabel && !row.author_id && row.channel === "text" && !row.is_system) authorLabel = textMessageAuthorName;
    return {
      id: row.id,
      body: row.body,
      visibility: row.visibility,
      isSystem: Boolean(row.is_system),
      channel: row.channel,
      createdAt: row.created_at,
      byKyle,
      authorLabel,
    };
  });

  const signed = await createSignedAttachmentUrls(
    ((attachments.data ?? []) as Array<{
      id: string;
      storage_path: string;
      file_name: string;
      file_size: number | null;
      message_id: string | null;
      visibility: TicketMessageVisibility;
    }>).filter((row) => admin || row.visibility === "public"),
  );

  const textRows = (texts.data ?? []) as Array<{
    id: string;
    ticket_message_id: string | null;
    direction: "in" | "out";
    body: string;
    created_at: string;
    delivery_status: ConversationDeliveryStatus | null;
    delivery_error_code: string | null;
    send_finished_at: string | null;
    retry_of_id: string | null;
  }>;
  const retried = new Set(textRows.flatMap((row) => (row.retry_of_id ? [row.retry_of_id] : [])));
  const chatTexts: TicketChatTextRow[] = textRows.map((row) => ({
    id: row.id,
    ticketMessageId: row.ticket_message_id,
    direction: row.direction,
    body: row.body,
    createdAt: row.created_at,
    deliveryStatus: row.delivery_status,
    deliveryErrorCode: row.delivery_error_code,
    sendFinishedAt: row.send_finished_at ?? null,
    retried: retried.has(row.id),
  }));

  const chatDeliveries: TicketChatDeliveryRow[] = (
    (deliveries.data ?? []) as Array<{
      message_id: string;
      status: DeliveryStatus;
      failure: DeliveryFailure | null;
      emailed_audiences: string[] | null;
      updated_at: string;
    }>
  ).map((row) => ({
    messageId: row.message_id,
    status: row.status,
    failure: row.failure,
    partlyEmailed: (row.emailed_audiences ?? []).length > 0,
    updatedAt: row.updated_at,
  }));

  const items = ticketChatTimeline(
    {
      ticket: {
        id: ticket.id,
        channel: ticket.channel,
        description: ticket.description,
        createdAt: ticket.created_at,
        openedByKyle: Boolean(opener?.isAdmin),
        openerLabel: opener?.name ?? (ticket.channel === "text" ? textMessageAuthorName : null),
      },
      messages: rows,
      attachments: signed.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        visibility: row.visibility,
        fileName: row.file_name,
        sizeLabel: row.file_size ? formatFileSize(row.file_size) : null,
        href: row.signedUrl,
      })),
      texts: admin ? chatTexts : [],
      deliveries: admin ? chatDeliveries : [],
    },
    { audience: options.audience, now: options.now ?? new Date() },
  );

  if (!admin) return { items, destination: null };
  const logged = ticket.channel === "logged";
  // Only a hint for the reply box: a failed lookup never fails the page.
  const [textNumber, recipients] = logged
    ? [null, null]
    : await Promise.all([
        textReplyNumber(supabase, ticket),
        listClientContactEmails(ticket.organization_id).catch((error: unknown) => {
          console.error("Ticket chat recipients error:", errorSummary(error));
          return null;
        }),
      ]);
  const attachmentWarning = logged ? null : replyAttachmentWarning({ texted: Boolean(textNumber), recipients });
  return {
    items,
    destination: {
      ...ticketReplyDestination({
        channel: ticket.channel,
        textNumber,
        // Only texts in the conversation: without one the Inbox page is a 404.
        inboxHref:
          logged && chatTexts.some((text) => text.direction === "in")
            ? `/admin/inbox/${encodeURIComponent(ticket.organization_id)}`
            : null,
      }),
      ...(attachmentWarning ? { attachmentWarning } : {}),
    },
  };
}

/**
 * The number a Ticket's reply would go to: the number that last
 * texted about it (as `desk_authorize_client_text` picks it), while still
 * saved to the Ticket's client with texting on and not opted out. The desk
 * checks all of it again when it sends, and emails if it can't text.
 * `inbound_texts` and the opt-out record are service-role only: read here
 * on the server, after the admin check, and only the masked number (or
 * "Email client") reaches the page.
 */
async function textReplyNumber(supabase: SupabaseClient, ticket: TicketChatTicket): Promise<string | null> {
  const latest = await createAdminSupabaseClient()
    .from("inbound_texts")
    .select("from_number")
    .eq("ticket_id", ticket.id)
    .order("received_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest.error) {
    console.error("Ticket chat reply number error:", errorSummary(latest.error));
    return null;
  }
  const number = (latest.data as { from_number: string } | null)?.from_number;
  if (!number) return null;
  const { data, error } = await supabase
    .from("contact_phone_numbers")
    .select("organization_id, texting_enabled")
    .eq("phone_e164", number)
    .maybeSingle();
  if (error) {
    console.error("Ticket chat reply number error:", errorSummary(error));
    return null;
  }
  const row = data as { organization_id: string; texting_enabled: boolean } | null;
  if (!row || row.organization_id !== ticket.organization_id || !row.texting_enabled) return null;
  const optedOut = await createAdminSupabaseClient().rpc("sms_is_opted_out", { p_phone_e164: number });
  if (optedOut.error) {
    console.error("Ticket chat reply number error:", errorSummary(optedOut.error));
    return null;
  }
  return optedOut.data === true ? null : number;
}
