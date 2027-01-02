/**
 * The Ticket page's chat timeline, built on the server for one audience
 * (spec #184, "Chat component"). Pure: the rows come from
 * `loadTicketChat` (`src/lib/ticketChatData.ts`) or a test.
 *
 * - `admin`: every message, internal notes as private cards, AI triage as
 *   one collapsed card where the Ticket opened, and each text reply with
 *   its delivery status (from `text_conversation_messages`, joined by
 *   `ticket_message_id`; a Try again resend has no Ticket message and shows
 *   as its own text), and each reply that didn't reach the client (from
 *   `ticket_deliveries`).
 * - `client` (the portal, #191): public messages only. Notes, triage,
 *   internal attachments, delivery status and conversation texts are never
 *   put in the timeline, whatever the caller passes.
 */
import type { ChatAttachment, ChatChannel, ChatDelivery, ChatTimelineItem } from "@/components/crm/chat/types";
import { chatItemTime, textChatDelivery, textDestinationLabel } from "@/lib/chatTimeline";
import type { ClientEmailRecipients, ConversationDeliveryStatus, DeliveryFailure, DeliveryStatus } from "@/lib/ticketDesk/ports";
import type { TicketChannel, TicketMessageVisibility } from "@/types/crm";

export type TicketChatAudience = "admin" | "client";

export interface TicketChatMessageRow {
  id: string;
  body: string;
  visibility: TicketMessageVisibility;
  isSystem: boolean;
  /** The channel it was posted through (an admin's screen reply is `portal`). */
  channel: TicketChannel;
  createdAt: string;
  /** Written by an admin (Kyle). */
  byKyle: boolean;
  /** Who wrote it, when worth showing. Never an email address in client mode. */
  authorLabel: string | null;
}

export interface TicketChatAttachmentRow extends ChatAttachment {
  /** Null: attached to the Ticket's opening message. */
  messageId: string | null;
  visibility: TicketMessageVisibility;
}

/** Admin only: an outbound or inbound text on this Ticket, from the conversation. */
export interface TicketChatTextRow {
  id: string;
  /** The Ticket message it was sent as; null for a Try again resend. */
  ticketMessageId: string | null;
  direction: "in" | "out";
  body: string;
  createdAt: string;
  deliveryStatus: ConversationDeliveryStatus | null;
  deliveryErrorCode: string | null;
  /** When its send's outcome was recorded; null while it is going out (or its request died). */
  sendFinishedAt: string | null;
  /** Try again was already used on it. */
  retried: boolean;
}

/** Admin only: what became of delivering one of Kyle's replies (`ticket_deliveries`). */
export interface TicketChatDeliveryRow {
  messageId: string;
  status: DeliveryStatus;
  failure: DeliveryFailure | null;
  /** Some of the client's contacts got it. */
  partlyEmailed: boolean;
  updatedAt: string;
}

export interface TicketChatSource {
  ticket: {
    id: string;
    channel: TicketChannel;
    /** The opening message. */
    description: string;
    createdAt: string;
    /** Kyle opened it for the client (shown on his side). */
    openedByKyle: boolean;
    openerLabel: string | null;
  };
  /** Oldest first. */
  messages: TicketChatMessageRow[];
  attachments: TicketChatAttachmentRow[];
  /** Admin only; ignored for the client. */
  texts?: TicketChatTextRow[];
  /** Admin only; ignored for the client. */
  deliveries?: TicketChatDeliveryRow[];
}

const priorityPattern = /^Priority:\s*([^—\-(]+?)\s*(?:—|-|\(|$)/m;
const categoryPattern = /^Category:\s*([^(—]+?)\s*(?:\(|—|$)/m;

/** The triage card's one-line summary and flags, read from its note. */
export function triageCard(note: string): { summary: string; flags: string[] } {
  const lines = note.split("\n").map((line) => line.trim());
  const summary =
    lines.find((line) => line.startsWith("Summary:"))?.slice("Summary:".length).trim() ||
    lines.find((line) => line && !line.startsWith("AI TRIAGE")) ||
    "AI triage";
  const flags: string[] = [];
  const priority = note.match(priorityPattern)?.[1]?.trim();
  if (priority) flags.push(`${priority} priority`);
  const category = note.match(categoryPattern)?.[1]?.trim();
  if (category) flags.push(category);
  if (/LIKELY OUT OF SCOPE/.test(note)) flags.push("Likely out of scope");
  return { summary, flags };
}

function attachmentsFor(rows: TicketChatAttachmentRow[], messageId: string | null): ChatAttachment[] {
  return rows
    .filter((row) => row.messageId === messageId)
    .map(({ id, fileName, sizeLabel, href }) => ({ id, fileName, sizeLabel, href }));
}

const deliveryFailureLabels: Record<DeliveryFailure, string> = {
  email: "The email couldn't be sent",
  recipients_lookup: "Couldn't look up the client's email",
  text: "The text couldn't be sent and there's no email on file",
};
/** The same lease `desk_claim_ticket_delivery` gives a retry. */
const DELIVERY_RETRY_LEASE_MS = 10 * 60 * 1000;

/** What to show for a reply that didn't (fully) reach the client; null when nothing is wrong. */
function replyChatDelivery(row: TicketChatDeliveryRow, now: Date): ChatDelivery | null {
  const retry = { retryable: true, retryReply: true };
  switch (row.status) {
    case "failed":
      return {
        state: "not_delivered",
        detail: row.partlyEmailed
          ? "Some contacts didn't get the email"
          : row.failure
            ? deliveryFailureLabels[row.failure]
            : null,
        ...retry,
      };
    case "sending":
      if (now.getTime() - Date.parse(row.updatedAt) < DELIVERY_RETRY_LEASE_MS) return { state: "sending" };
      return { state: "unknown", detail: "It may not have reached the client", ...retry };
    case "uncertain":
      return { state: "unknown", detail: "It may not have reached the client", ...retry };
    default:
      return null;
  }
}

/**
 * The Ticket's messages as a chat timeline for `audience`: the opening
 * message first, then (admin) the triage card, then everything else oldest
 * first.
 */
export function ticketChatTimeline(
  source: TicketChatSource,
  options: { audience: TicketChatAudience; now: Date },
): ChatTimelineItem[] {
  const admin = options.audience === "admin";
  const { ticket } = source;
  const messages = admin ? source.messages : source.messages.filter((message) => message.visibility === "public");
  const attachments = admin ? source.attachments : source.attachments.filter((row) => row.visibility === "public");
  const texts = admin ? (source.texts ?? []) : [];
  const textByMessage = new Map(texts.flatMap((text) => (text.ticketMessageId ? [[text.ticketMessageId, text]] : [])));

  const deliveries = admin && ticket.channel !== "logged" ? (source.deliveries ?? []) : [];
  const deliveryByMessage = new Map(deliveries.map((row) => [row.messageId, row]));

  const openedTime = chatItemTime(`${ticket.id}:opened`, ticket.createdAt, options.now);
  const opener: ChatTimelineItem = {
    ...openedTime,
    kind: ticket.openedByKyle ? "kyle_message" : "client_message",
    channel: ticket.channel,
    body: ticket.description,
    authorLabel: ticket.openerLabel,
    attachments: attachmentsFor(attachments, null),
  };

  const triage: ChatTimelineItem[] = [];
  const rest: ChatTimelineItem[] = [];

  for (const message of messages) {
    const time = chatItemTime(message.id, message.createdAt, options.now);
    const files = attachmentsFor(attachments, message.id);

    if (message.visibility === "internal") {
      if (!admin) continue;
      if (message.isSystem && !message.byKyle) {
        // Where the Ticket opened, under its day, whenever triage finished.
        triage.push({
          ...time,
          dayKey: openedTime.dayKey,
          dayLabel: openedTime.dayLabel,
          kind: "triage_summary",
          ...triageCard(message.body),
          detail: message.body,
        });
      } else {
        rest.push({ ...time, kind: "internal_note", body: message.body, authorLabel: message.authorLabel, attachments: files });
      }
      continue;
    }

    if (message.isSystem) {
      rest.push({ ...time, kind: "system_event", body: message.body });
      continue;
    }

    if (!message.byKyle) {
      rest.push({
        ...time,
        kind: "client_message",
        channel: message.channel,
        body: message.body,
        authorLabel: message.authorLabel,
        attachments: files,
        delivery: null,
      });
      continue;
    }

    const text = textByMessage.get(message.id);
    const delivery = text ? textChatDelivery(text, options.now) : null;
    const recorded = deliveryByMessage.get(message.id);
    const undelivered = recorded ? replyChatDelivery(recorded, options.now) : null;
    let channel: ChatChannel;
    if (text) channel = text.deliveryStatus === "email_fallback" ? "email" : "text";
    else channel = message.channel === "portal" ? ticket.channel : message.channel;
    rest.push({
      ...time,
      kind: "kyle_message",
      channel,
      body: message.body,
      authorLabel: message.authorLabel,
      attachments: files,
      delivery: undelivered ?? (delivery && text && delivery.retryable ? { ...delivery, retryId: text.id } : delivery),
    });
  }

  // Try again resends: a text on the Ticket with no Ticket message of its own.
  for (const text of texts) {
    if (text.ticketMessageId || text.direction !== "out") continue;
    rest.push({
      ...chatItemTime(text.id, text.createdAt, options.now),
      kind: "kyle_message",
      channel: text.deliveryStatus === "email_fallback" ? "email" : "text",
      body: text.body,
      attachments: [],
      delivery: textChatDelivery(text, options.now),
    });
  }

  // Stable: equal times keep the messages' order.
  rest.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return [opener, ...triage, ...rest];
}

export const LOGGED_TICKET_NOTICE =
  "Logged ticket: the client never gets a message about it. Public replies show in their portal history but aren't sent.";

/**
 * Where Kyle's public reply on a Ticket goes, for the reply box's switch
 * and send button. Any Ticket but a Logged one texts the number that last
 * texted about it while it is still saved to the client with texting on
 * (the desk re-checks, and emails instead if it can't text); otherwise the
 * client is emailed. A Logged ticket's reply is saved, never sent; when it
 * holds client texts, `inboxHref` says where to answer them.
 */
export function ticketReplyDestination(input: {
  channel: TicketChannel;
  textNumber: string | null;
  /** Logged tickets only: the Inbox conversation holding this Ticket's client texts. */
  inboxHref?: string | null;
}): { label: string; sendLabel: string; notice: string | null; inboxHref?: string } {
  if (input.channel === "logged") {
    return {
      label: "Reply",
      sendLabel: "Save reply",
      notice: LOGGED_TICKET_NOTICE,
      ...(input.inboxHref ? { inboxHref: input.inboxHref } : {}),
    };
  }
  if (input.textNumber) {
    return { label: "Text client", sendLabel: textDestinationLabel(input.textNumber), notice: null };
  }
  return { label: "Reply to client", sendLabel: "Email client", notice: null };
}

/**
 * What to tell Kyle when he attaches files to a public reply that its
 * recipient can't open from the message they get. `texted`: the reply goes
 * by text, which carries no files and doesn't mention them. An email names
 * them, but only portal members can open them. `recipients` is null when
 * the lookup failed. Null when there is nothing to warn about.
 */
export function replyAttachmentWarning(input: {
  texted: boolean;
  recipients: ClientEmailRecipients | null;
}): string | null {
  const portal = (input.recipients?.portalMembers.length ?? 0) > 0;
  const direct = (input.recipients?.directContacts.length ?? 0) > 0;
  if (input.texted) {
    const lead = "Texts don't include or mention attachments.";
    if (!input.recipients) return `${lead} Only someone with portal access can open them, in the portal.`;
    if (!portal) return `${lead} This client has no portal access, so they can't open these files.`;
    return `${lead} The client can open them only in the portal.`;
  }
  if (!direct) return null;
  const lead = "The email only names attachments.";
  return portal
    ? `${lead} Some of this client's contacts have no portal access, so they can't open these files.`
    : `${lead} This client has no portal access, so they can't open these files.`;
}
