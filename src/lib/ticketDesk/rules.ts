import type { TicketChannel, TicketStatus } from "@/types/crm";

/** How long a client's text keeps joining their latest Ticket. */
export const TEXT_JOIN_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The 3-day join rule: a client's text joins their latest Ticket if it
 * changed in the last 3 days, whatever its state (a Done Ticket reopens).
 */
export function textJoinsTicket(
  latest: { lastActivityAt: string } | null,
  now: Date,
): boolean {
  if (!latest) return false;
  const lastActivity = Date.parse(latest.lastActivityAt);
  if (Number.isNaN(lastActivity)) return false;
  return now.getTime() - lastActivity <= TEXT_JOIN_WINDOW_MS;
}

/**
 * A client message reopens a Waiting-on-client or Done Ticket to Open.
 * Returns the patch to apply, or null when the state stays as it is.
 */
export function statusAfterReply(
  currentStatus: TicketStatus,
): { status: "open"; doneAt: null } | null {
  if (currentStatus === "waiting_on_client" || currentStatus === "done") {
    return { status: "open", doneAt: null };
  }
  return null;
}

const TEXT_TITLE_MAX = 80;

/** A Text Ticket's title: the text's first line, shortened to fit. */
export function textTicketTitle(body: string): string {
  const firstLine =
    body.trim().split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (!firstLine) return "Text message";
  if (firstLine.length <= TEXT_TITLE_MAX) return firstLine;
  return `${firstLine.slice(0, TEXT_TITLE_MAX - 1).trimEnd()}…`;
}

/** Images aren't stored yet; the Ticket just notes that one arrived. */
export function textBodyWithMedia(body: string, mediaCount: number): string {
  const text = body.trim();
  if (mediaCount <= 0) return text;
  const note =
    mediaCount === 1 ? "[image received]" : `[${mediaCount} images received]`;
  return text ? `${text}\n\n${note}` : note;
}

// Twilio's default opt-out, opt-in and help keywords. Twilio answers these
// itself; they are never client requests.
const CARRIER_KEYWORDS = new Set([
  "stop",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "revoke",
  "optout",
  "start",
  "yes",
  "unstop",
  "help",
  "info",
]);

/** Whether a text is only a carrier keyword (STOP, START, HELP, ...). */
export function isCarrierKeyword(body: string): boolean {
  return CARRIER_KEYWORDS.has(body.trim().toLowerCase());
}

/**
 * Whether the desk may message the client about a Ticket on this Channel.
 * A Logged ticket is silent: Kyle keeps that conversation on his personal
 * phone, so no acknowledgement, Relay alert reply, reply delivery or Done
 * notice ever reaches the client (GLOSSARY.md, "Logged ticket"). Every
 * client-facing send, email or text, must check this.
 */
export function messagesClient(channel: TicketChannel): boolean {
  return channel !== "logged";
}
