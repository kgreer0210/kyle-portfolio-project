/**
 * Server-side builders for the shared chat view's timeline
 * (`src/components/crm/chat`). Times are labeled here, in one time zone, so
 * the server render and the browser agree. A builder decides what its mode
 * may show: whatever it leaves out never reaches the browser.
 */
import type { ChatItemTime, ChatTimelineItem } from "@/components/crm/chat/types";
import type { InboxConversation } from "@/lib/inbox";

/** Kyle's time zone (Georgia): every chat time and day separator uses it. */
export const CHAT_TIME_ZONE = "America/New_York";

const dayKeyFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: CHAT_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const timeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: CHAT_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});
const dayLabelFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: CHAT_TIME_ZONE,
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

/** Newer ICU puts a narrow no-break space before AM/PM; keep plain spaces. */
const plain = (value: string) => value.replace(/[  ]/g, " ");

function dayKeyOf(date: Date): string {
  return dayKeyFormat.format(date);
}

/** The calendar day before a "YYYY-MM-DD" key. */
function dayBefore(key: string): string {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

/** An item's time, time label and day separator, relative to `now`. */
export function chatItemTime(id: string, at: string, now: Date): ChatItemTime {
  const date = new Date(at);
  const dayKey = dayKeyOf(date);
  const today = dayKeyOf(now);
  const dayLabel =
    dayKey === today ? "Today" : dayKey === dayBefore(today) ? "Yesterday" : plain(dayLabelFormat.format(date));
  return { id, at, timeLabel: plain(timeFormat.format(date)), dayKey, dayLabel };
}

/** "(478) …-1234" for a US number; "…1234" otherwise. */
export function maskedNumber(phoneE164: string): string {
  const us = phoneE164.match(/^\+1(\d{3})\d{3}(\d{4})$/);
  return us ? `(${us[1]}) …-${us[2]}` : `…${phoneE164.slice(-4)}`;
}

/** The send button's label for a text: "Text (478) …-1234". */
export function textDestinationLabel(phoneE164: string): string {
  return `Text ${maskedNumber(phoneE164)}`;
}

/**
 * A client's text conversation (the admin Inbox) as an admin timeline:
 * client texts on the left, Kyle's on the right, each a Text message, with
 * a "#12" chip for texts that belong to a Ticket and pending texts marked.
 * Admin-only: never build a client-mode timeline from a conversation.
 */
export function inboxChatTimeline(conversation: InboxConversation, now: Date): ChatTimelineItem[] {
  return conversation.texts.map((text) => ({
    ...chatItemTime(text.id, text.createdAt, now),
    kind: text.direction === "in" ? "client_message" : "kyle_message",
    channel: "text",
    body: text.body,
    authorLabel:
      text.direction === "in" ? (text.contactName ?? (text.fromNumber ? maskedNumber(text.fromNumber) : null)) : null,
    attachments: [],
    ticket: text.ticket
      ? {
          id: text.ticket.id,
          number: text.ticket.number,
          href: `/admin/tickets/${encodeURIComponent(text.ticket.id)}`,
        }
      : null,
    pending: text.pendingState === "pending",
  }));
}
