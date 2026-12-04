/**
 * Server-side builders for the shared chat view's timeline
 * (`src/components/crm/chat`). Times are labeled here, in one time zone, so
 * the server render and the browser agree. A builder decides what its mode
 * may show: whatever it leaves out never reaches the browser.
 */
import type { ChatDelivery, ChatItemTime, ChatTimelineItem } from "@/components/crm/chat/types";
import type { InboxConversation, InboxText } from "@/lib/inbox";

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

/** Twilio error codes worth naming on a Not delivered bubble. */
const deliveryErrorLabels: Record<string, string> = {
  "21610": "The number texted STOP",
  "30003": "Unreachable phone",
  "30004": "Blocked by the recipient",
  "30005": "Unknown or inactive number",
  "30006": "Landline or unreachable carrier",
  "30007": "Filtered by the carrier",
  "30008": "Unknown carrier error",
};

/** How long an unfinished claim reads as Sending (`desk_claim_send_state`'s in-flight window). */
const SEND_IN_FLIGHT_MS = 60_000;

/**
 * An outbound conversation text's delivery state for its bubble (admin
 * only; never put it in a client-mode timeline). Twilio's queued, accepted
 * and sending read as Sending; failed and undelivered as Not delivered,
 * with Try again until it has been retried. An outbound text with no
 * status reads Sending while its send is under way (not finished, claimed
 * under 60 seconds ago, as the desk counts a claim in flight), and Status
 * unknown after (its send timed out, or its request died before recording
 * what happened), never as a plain sent bubble.
 */
export function textChatDelivery(
  text: Pick<InboxText, "deliveryStatus" | "deliveryErrorCode" | "retried" | "createdAt" | "sendFinishedAt">,
  now: Date,
): ChatDelivery | null {
  switch (text.deliveryStatus) {
    case "queued":
    case "accepted":
    case "sending":
      return { state: "sending" };
    case "sent":
      return { state: "sent" };
    case "delivered":
      return { state: "delivered" };
    case "failed":
    case "undelivered": {
      const code = text.deliveryErrorCode;
      return {
        state: "not_delivered",
        detail: code ? (deliveryErrorLabels[code] ?? `Twilio error ${code}`) : null,
        retryable: !text.retried,
      };
    }
    case "email_fallback":
      return { state: "email_fallback" };
    case null:
      return text.sendFinishedAt === null && now.getTime() - Date.parse(text.createdAt) < SEND_IN_FLIGHT_MS
        ? { state: "sending" }
        : { state: "unknown" };
  }
}

/**
 * A client's text conversation (the admin Inbox) as an admin timeline:
 * client texts on the left, Kyle's on the right, each a Text message, with
 * a "#12" chip for texts that belong to a Ticket, pending texts marked, and
 * each of Kyle's texts with its delivery status.
 * Admin-only: never build a client-mode timeline from a conversation.
 */
export function inboxChatTimeline(conversation: InboxConversation, now: Date): ChatTimelineItem[] {
  return conversation.texts.map((text) => ({
    ...chatItemTime(text.id, text.createdAt, now),
    kind: text.direction === "in" ? "client_message" : "kyle_message",
    // A Ticket reply emailed instead is shown where the text would be, as Email.
    channel: text.deliveryStatus === "email_fallback" ? "email" : "text",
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
    delivery: text.direction === "out" ? textChatDelivery(text, now) : null,
  }));
}
