import type { TicketChannel, TicketPriority, TicketStatus } from "@/types/crm";
import type { HeldConversationState } from "@/lib/ticketDesk/ports";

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

// Twilio's default opt-out, opt-in and help keywords. They are never client
// requests: STOP-style words record an opt-out, START-style words clear it,
// and HELP-style words get a short contact reply.
export type CarrierKeyword = "stop" | "start" | "help";

const CARRIER_KEYWORDS = new Map<string, CarrierKeyword>(Object.entries({
  stop: "stop",
  stopall: "stop",
  unsubscribe: "stop",
  cancel: "stop",
  end: "stop",
  quit: "stop",
  revoke: "stop",
  optout: "stop",
  start: "start",
  yes: "start",
  unstop: "start",
  help: "help",
  info: "help",
} satisfies Record<string, CarrierKeyword>));

/** Which carrier keyword a text is, if it is only one (STOP, START, HELP, ...). */
export function carrierKeyword(body: string): CarrierKeyword | null {
  return CARRIER_KEYWORDS.get(body.trim().toLowerCase()) ?? null;
}

/** Whether a text is only a carrier keyword (STOP, START, HELP, ...). */
export function isCarrierKeyword(body: string): boolean {
  return carrierKeyword(body) !== null;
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

/** A Relay reply is accepted only if it answers an alert this recent (ADR-0002). */
export const RELAY_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether Kyle gets Relay alerts about a Ticket on this Channel. Logged
 * tickets never alert: Kyle logged them himself from his personal phone.
 */
export function sendsRelayAlert(channel: TicketChannel): boolean {
  return channel !== "logged";
}

/** Triage flags as shown in a new Ticket's first Relay alert. */
export function relayTriageFlags(
  triage: {
    likelyOutOfScope: boolean | null;
    appliedPriority: TicketPriority;
    workScope: string;
    missingInfo: string[];
  } | null,
): string[] {
  if (!triage) return [];
  const flags: string[] = [];
  if (triage.likelyOutOfScope) flags.push("⚠ likely out of scope");
  if (triage.appliedPriority === "urgent") flags.push("⚠ urgent");
  if (triage.workScope === "major") flags.push("⚠ major work");
  if (triage.missingInfo.length > 0) flags.push("⚠ missing info");
  return flags;
}

const RELAY_EXCERPT_MAX = 300;

/** A Relay alert, e.g. "[#12 Acme] can you swap the hero image?". */
export function formatRelayAlert(
  ticket: { number: number; organizationName: string },
  text: string,
  flags: string[] = [],
): string {
  const alert = `[#${ticket.number} ${ticket.organizationName}] ${relayExcerpt(text)}`;
  return flags.length > 0 ? `${alert}\n${flags.join(" · ")}` : alert;
}

/** What a new Ticket's alert quotes: the title, then the description unless it repeats it. */
export function newTicketAlertText(ticket: { title: string; description: string }): string {
  const title = ticket.title.trim();
  const description = ticket.description.trim();
  if (!description || description.startsWith(title.replace(/…$/, ""))) {
    return description || title;
  }
  return `${title}: ${description}`;
}

/**
 * How Kyle's text reply is routed: plain (the Ticket in his latest alert),
 * `#12 …` (Ticket 12), `#new …` (split the client's latest text into a
 * new Ticket), `#ok` or `#ok H7 …` (approve a held conversation, with
 * optional words for the client), or `#H7 …` (answer held conversation 7;
 * `#H7 IGNORE` dismisses it). `body` is the reply without the prefix; it
 * may be empty. Matching is case-insensitive.
 */
export type RelayReplyRoute =
  | { kind: "latest"; body: string }
  | { kind: "number"; number: number; body: string }
  | { kind: "new"; body: string }
  /** `heldNumber` is null for a bare `#ok`: the latest held-text alert. */
  | { kind: "approve"; heldNumber: number | null; body: string }
  | { kind: "held"; heldNumber: number; body: string; ignore: boolean };

export function parseRelayReply(text: string): RelayReplyRoute {
  const trimmed = text.trim();
  const split = /^#new\b[\s:,-]*/i.exec(trimmed);
  if (split) return { kind: "new", body: trimmed.slice(split[0].length).trim() };
  const approve = /^#ok\b[\s:,-]*(?:h(\d{1,9})\b[\s:,-]*)?/i.exec(trimmed);
  if (approve) {
    return {
      kind: "approve",
      heldNumber: approve[1] ? Number.parseInt(approve[1], 10) : null,
      body: trimmed.slice(approve[0].length).trim(),
    };
  }
  const held = /^#h(\d{1,9})\b[\s:,-]*/i.exec(trimmed);
  if (held) {
    const body = trimmed.slice(held[0].length).trim();
    return { kind: "held", heldNumber: Number.parseInt(held[1], 10), body, ignore: isIgnoreReply(body) };
  }
  const numbered = /^#(\d{1,9})\b[\s:,-]*/.exec(trimmed);
  if (numbered) {
    return {
      kind: "number",
      number: Number.parseInt(numbered[1], 10),
      body: trimmed.slice(numbered[0].length).trim(),
    };
  }
  return { kind: "latest", body: trimmed };
}

function relayExcerpt(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= RELAY_EXCERPT_MAX
    ? oneLine
    : `${oneLine.slice(0, RELAY_EXCERPT_MAX - 1).trimEnd()}…`;
}

/** An "[unknown]" Relay alert about an Unmatched text. */
export function formatUnmatchedAlert(fromNumber: string, text: string): string {
  return `[unknown] ${fromNumber}: ${relayExcerpt(text)}\nReply IGNORE to dismiss, or assign it in the admin.`;
}

/** How a held conversation is named in alerts and replies: `H7`. */
export function heldLabel(number: number): string {
  return `H${number}`;
}

/** A held-text Relay alert, e.g. "[held H7 Acme] got the announcement, thanks". */
export function formatHeldAlert(
  conversation: { number: number; organizationName: string },
  text: string,
): string {
  return `[held ${heldLabel(conversation.number)} ${conversation.organizationName}] ${relayExcerpt(text)}\n#ok to make a ticket, IGNORE to dismiss, or reply to answer`;
}

/** Why Kyle's answer to a held text couldn't be texted to the client. */
export type HeldAnswerRefusal = "opted_out" | "texting_off" | "number_changed" | "not_sent";

const heldAnswerRefusalPhrases: Record<HeldAnswerRefusal, string> = {
  opted_out: "they texted STOP",
  texting_off: "texting is off for their number",
  number_changed: "their number was removed or moved to another client",
  not_sent: "the text didn't go through",
};

/**
 * Texted to Kyle (a notice, not an alert) when his answer to a held text
 * wasn't sent: it names the client and why. A held conversation is still
 * waiting, so it says how to approve instead; an answered one stays
 * answered; an approved one (the daily backstop) is a Ticket now.
 */
export function formatHeldAnswerNotSentNotice(
  conversation: { number: number; organizationName: string; state: HeldConversationState },
  reason: HeldAnswerRefusal,
): string {
  const label = heldLabel(conversation.number);
  const notSent = `Not sent: I couldn't text your answer to ${conversation.organizationName} because ${heldAnswerRefusalPhrases[reason]}.`;
  switch (conversation.state) {
    case "answered":
      return `${notSent} ${label} stays answered.`;
    case "approved":
      return `${notSent} ${label} is a ticket now, so reply there.`;
    case "ignored":
      return `${notSent} You dismissed ${label}.`;
    default:
      return `${notSent} ${label} is still waiting. Reply #ok ${label} to make it a ticket.`;
  }
}

/**
 * Texted to Kyle when his answer's send timed out or its outcome is
 * otherwise unknown: it may have arrived, so it is never sent again.
 */
export function formatHeldAnswerUncertainNotice(conversation: {
  number: number;
  organizationName: string;
}): string {
  return `Check ${heldLabel(conversation.number)}: your answer to ${conversation.organizationName} may not have arrived. I won't send it again, so text them yourself if they don't reply.`;
}

/** Texted to Kyle when he replies about a held conversation he ignored: nothing was sent. */
export function formatHeldIgnoredNotice(conversation: { number: number }): string {
  return `Not sent: you dismissed ${heldLabel(conversation.number)}, so nothing went to the client.`;
}

/** Texted to Kyle when IGNORE names a held conversation already approved or answered. */
export function formatHeldNotIgnoredNotice(
  conversation: { number: number },
  state: "approved" | "answered",
): string {
  const label = heldLabel(conversation.number);
  return state === "approved"
    ? `Not ignored: ${label} is already a ticket, so I left it open. Close it in the admin if you don't need it.`
    : `Not ignored: you already answered ${label}, so I left it as it was.`;
}

/** Whether Kyle's Relay reply is IGNORE (dismiss an Unmatched text). */
export function isIgnoreReply(text: string): boolean {
  return /^ignore[.!]?$/i.test(text.trim());
}

/**
 * HTTP statuses after which a provider (Twilio, Notion) may still have
 * applied the request: a request timeout, an internal error, or a gateway
 * that gave up waiting for the server.
 */
const UNCERTAIN_PROVIDER_STATUSES = new Set([408, 500, 502, 504]);

/**
 * Whether a failed Twilio or Notion call may still have taken effect. Only
 * an answer the provider sent back with a status outside
 * `UNCERTAIN_PROVIDER_STATUSES` (a 4xx refusal, 429, 503) proves nothing was
 * done. A timeout, a dropped connection or any error without a status is
 * uncertain: the side effect must not be repeated.
 */
export function providerOutcomeUncertain(error: unknown): boolean {
  const status =
    error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  if (typeof status !== "number" || !Number.isInteger(status)) return true;
  return UNCERTAIN_PROVIDER_STATUSES.has(status);
}

/**
 * What triage reads for a Ticket approved from a held conversation: every
 * held text, oldest first, within `limit` characters, so a long early text
 * never crowds out the later ones. Each text gets a fair share (a short
 * one's unused share goes to the rest); a text over its share keeps its
 * start and end and loses the middle.
 */
export function heldTextsTriageDescription(bodies: string[], limit: number): string {
  const separator = "\n\n";
  const whole = bodies.join(separator);
  if (whole.length <= limit) return whole;
  let available = Math.max(0, limit - separator.length * (bodies.length - 1));
  const shares = new Array<number>(bodies.length).fill(0);
  // Shortest first: each takes what it needs up to an even split of what is left.
  const order = bodies.map((body, index) => index).sort((a, b) => bodies[a].length - bodies[b].length);
  for (const [position, index] of order.entries()) {
    const share = Math.floor(available / (order.length - position));
    shares[index] = Math.min(bodies[index].length, share);
    available -= shares[index];
  }
  return bodies.map((body, index) => trimMiddle(body, shares[index])).join(separator);
}

function trimMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = " … ";
  if (max <= marker.length + 1) return text.slice(0, max);
  const keep = max - marker.length;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}${marker}${text.slice(text.length - (keep - head))}`;
}
