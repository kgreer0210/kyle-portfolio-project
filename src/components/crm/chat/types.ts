/**
 * The shared chat view's data (spec #184, "Chat component"): a normalized
 * timeline the server builds, so the browser only ever gets what its mode
 * may show. Pure types and constants: safe to import from server and client
 * code.
 *
 * Client mode: the server builds the timeline from public messages only.
 * Internal notes, triage, delivery status, Ticket chips, conversation-only
 * texts and pending state are never put in it, not just hidden. The view
 * also drops admin-only kinds in client mode, as a second guard.
 */
import type { TicketChannel } from "@/types/crm";

/** `admin`: Kyle's view (client left, Kyle right). `client`: the portal (client right, Kyle left). */
export type ChatMode = "admin" | "client";

/** How a message came or went. Shown as a small label (Text, Portal, Email, Logged). */
export type ChatChannel = TicketChannel;

export interface ChatAttachment {
  id: string;
  fileName: string;
  /** "12 KB", or null when unknown. */
  sizeLabel: string | null;
  /** A signed URL, or null when the file is unavailable. */
  href: string | null;
}

/** The Ticket a text belongs to, shown as a "#12" chip (admin conversation only). */
export interface ChatTicketChip {
  id: string;
  number: number;
  href: string;
}

/**
 * An outbound text's delivery state (admin only). `not_delivered` covers
 * Twilio's failed and undelivered; `retryable` shows Try again (#189).
 * `email_fallback`: a Ticket reply that went by email instead. `unknown`:
 * no status, because the send timed out or its outcome was never recorded.
 */
export type ChatDeliveryState = "sending" | "sent" | "delivered" | "not_delivered" | "email_fallback" | "unknown";

export interface ChatDelivery {
  state: ChatDeliveryState;
  /** Why it wasn't delivered, when known. */
  detail?: string | null;
  retryable?: boolean;
  /**
   * The conversation text Try again resends, when it isn't the item's own
   * id (a Ticket reply's text). Defaults to the item's id.
   */
  retryId?: string;
  /** Try again delivers the item's own Ticket reply again (`retryReplyDelivery`). */
  retryReply?: boolean;
}

/**
 * Every item's time. Labels are made on the server in one time zone
 * (`CHAT_TIME_ZONE`), so the server render and the browser agree.
 */
export interface ChatItemTime {
  id: string;
  /** ISO timestamp; the order the server sorted by. */
  at: string;
  /** "3:05 PM". */
  timeLabel: string;
  /** Groups items under one day separator, e.g. "2026-12-04". */
  dayKey: string;
  /** The separator's text: "Today", "Yesterday", or "Wed, Dec 2, 2026". */
  dayLabel: string;
}

/** A message from the client (`client_message`) or from Kyle (`kyle_message`). */
export interface ChatMessageItem extends ChatItemTime {
  kind: "client_message" | "kyle_message";
  channel: ChatChannel;
  body: string;
  /** Who sent it, when worth showing ("Jane Doe", "(478) …-0101"). */
  authorLabel?: string | null;
  attachments: ChatAttachment[];
  /** Admin only: an outbound text's delivery state. */
  delivery?: ChatDelivery | null;
  /** Admin conversation only: the Ticket this text belongs to. */
  ticket?: ChatTicketChip | null;
  /** Admin Inbox only: a Pending text, highlighted. */
  pending?: boolean;
}

/** Admin only: a private note. */
export interface ChatNoteItem extends ChatItemTime {
  kind: "internal_note";
  body: string;
  authorLabel?: string | null;
  attachments: ChatAttachment[];
}

/** Admin only: AI triage, one collapsed card where the Ticket opened. */
export interface ChatTriageItem extends ChatItemTime {
  kind: "triage_summary";
  summary: string;
  /** Short flags ("likely out of scope", "urgent"). */
  flags: string[];
  /** The full triage note, shown when the card is opened. */
  detail?: string | null;
}

/** A status change or other event, centered and quiet. */
export interface ChatSystemItem extends ChatItemTime {
  kind: "system_event";
  body: string;
}

export type ChatTimelineItem = ChatMessageItem | ChatNoteItem | ChatTriageItem | ChatSystemItem;

/** Kinds a client-mode timeline must never contain. */
export const ADMIN_ONLY_CHAT_KINDS: ReadonlyArray<ChatTimelineItem["kind"]> = [
  "internal_note",
  "triage_summary",
];

/** One choice in the reply box's switch ("Text client", "Internal note"). */
export interface ChatComposerMode {
  key: string;
  /** The switch's label. */
  label: string;
  /** The send button's label, naming where it goes ("Text (478) …-1234", "Save note"). */
  sendLabel: string;
  /** `note` tints the box amber. */
  tone?: "default" | "note";
  placeholder?: string;
  /** Set when this mode can't send now; shown instead of the box. */
  disabledReason?: string | null;
  /** Shown while files are attached in this mode. */
  attachmentWarning?: string | null;
}

/** Twilio's limit for one message body: the quick reply box's maximum. */
export const QUICK_REPLY_MAX_LENGTH = 1600;

/** The longest Ticket title Convert to Ticket accepts. */
export const TICKET_TITLE_MAX_LENGTH = 200;
