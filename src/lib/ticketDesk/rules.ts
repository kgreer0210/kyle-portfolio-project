import type { RelayFallbackChannel, TextDeliveryStatus } from "@/lib/ticketDesk/ports";
import type { TicketChannel, TicketPriority, TicketStatus } from "@/types/crm";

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
 * phone, so no reply delivery or Done notice (GLOSSARY.md, "Logged ticket"). Every client-facing send, email or text, must check this.
 */
export function messagesClient(channel: TicketChannel): boolean {
  return channel !== "logged";
}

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

/**
 * A Relay alert about a Portal Ticket or a client's portal or email reply,
 * e.g. "[#12 Acme] can you swap the hero image?", with an excerpt of about
 * 80 characters, any triage flags, and the admin Ticket link on the last
 * line (spec #184: every alert carries an admin link).
 */
export function formatRelayAlert(
  ticket: { id: string; number: number; organizationName: string },
  text: string,
  flags: string[],
  siteUrl: string,
): string {
  const lines = [`[#${ticket.number} ${ticket.organizationName}] ${alertExcerpt(text)}`];
  if (flags.length > 0) lines.push(flags.join(" · "));
  lines.push(adminTicketUrl(siteUrl, ticket.id));
  return lines.join("\n");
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

/** How much of a client's text an alert quotes, so it reads at a glance. */
export const ALERT_EXCERPT_MAX = 80;

function alertExcerpt(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= ALERT_EXCERPT_MAX
    ? oneLine
    : `${oneLine.slice(0, ALERT_EXCERPT_MAX - 1).trimEnd()}…`;
}

function adminUrl(siteUrl: string, path: string): string {
  return `${siteUrl.replace(/\/+$/, "")}${path}`;
}

/** The admin Inbox: every client's text conversation. */
export function adminInboxUrl(siteUrl: string): string {
  return adminUrl(siteUrl, "/admin/inbox");
}

/** A client's text conversation in the admin Inbox. */
export function adminConversationUrl(siteUrl: string, organizationId: string): string {
  return adminUrl(siteUrl, `/admin/inbox/${encodeURIComponent(organizationId)}`);
}

/** A Ticket's admin page. */
export function adminTicketUrl(siteUrl: string, ticketId: string): string {
  return adminUrl(siteUrl, `/admin/tickets/${encodeURIComponent(ticketId)}`);
}

/** The admin list of Unmatched texts. */
export function adminUnmatchedTextsUrl(siteUrl: string): string {
  return adminUrl(siteUrl, "/admin/tickets/unmatched");
}

/**
 * Kyle's alert about a client's text: the client (and contact, when known),
 * an excerpt of about 80 characters, and a link that needs his admin login.
 * A text that joined a Ticket names it and links to it, e.g.
 * "[#12 Acme · Jane Doe] can you swap the hero image?\nhttps://…/admin/tickets/…";
 * a Pending text links to the client's conversation in the Inbox.
 */
export function formatClientTextAlert(input: {
  organizationName: string;
  contactName: string | null;
  ticketNumber: number | null;
  text: string;
  url: string;
}): string {
  const who = [input.organizationName, input.contactName?.trim()].filter(Boolean).join(" · ");
  const subject = input.ticketNumber === null ? who : `#${input.ticketNumber} ${who}`;
  return `[${subject}] ${alertExcerpt(input.text)}\n${input.url}`;
}

/**
 * An "[unknown]" alert about an Unmatched text: the number and the link to
 * the Unmatched texts page, never its content (an unknown sender's words
 * stay off Kyle's lock screen).
 */
export function formatUnmatchedAlert(fromNumber: string, url: string): string {
  return `[unknown] ${fromNumber}\n${url}`;
}

/** A client's Bank documents tab on their admin record. */
export function adminBankDocumentsUrl(siteUrl: string, organizationId: string): string {
  return adminUrl(siteUrl, `/admin/clients/${encodeURIComponent(organizationId)}?tab=bank-documents`);
}

/**
 * Kyle's alert that a client sent a Bank document: the client and a link to
 * their Bank documents tab, never the file or anything from it.
 */
export function formatBankDocumentAlert(organizationName: string, url: string): string {
  return `[${organizationName}] Bank document received\n${url}`;
}

/**
 * The one answer to a text from Kyle's personal phone to the Business
 * number. Replies go out from the admin; nothing he texts there is relayed.
 */
export function kylePhoneAutoAnswer(inboxUrl: string): string {
  return `KYGR Solutions: Replies go out from the admin now, so this text went to no one. Open your Inbox: ${inboxUrl}`;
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

/** The Twilio status callback route's path (`src/app/api/twilio/status`). */
export const TEXT_STATUS_CALLBACK_PATH = "/api/twilio/status";

/** Where Twilio posts outbound texts' delivery status: its exact signed URL. */
export function textStatusCallbackUrl(siteUrl: string): string {
  return adminUrl(siteUrl, TEXT_STATUS_CALLBACK_PATH);
}

const TEXT_DELIVERY_RANK: Record<TextDeliveryStatus, number> = {
  queued: 0,
  accepted: 0,
  sending: 0,
  sent: 1,
  failed: 2,
  undelivered: 2,
  delivered: 3,
};

/**
 * Twilio's MessageStatus, if it is one a text's delivery tracks (else
 * null). `canceled` (Twilio dropped a queued text) counts as `failed`: it
 * never went out, and Kyle can try it again.
 */
export function parseTextDeliveryStatus(value: string | null | undefined): TextDeliveryStatus | null {
  const status = value?.trim().toLowerCase() ?? "";
  if (status === "canceled") return "failed";
  return Object.hasOwn(TEXT_DELIVERY_RANK, status) ? (status as TextDeliveryStatus) : null;
}

/**
 * Whether a callback moves a text's status forward: queued/accepted/sending
 * < sent < failed/undelivered < delivered. Failures are terminal except
 * that a later delivered wins; anything at or behind the saved status (a
 * late or repeated callback) is not applied.
 */
export function textDeliveryAdvances(
  current: TextDeliveryStatus | null,
  next: TextDeliveryStatus,
): boolean {
  return current === null || TEXT_DELIVERY_RANK[next] > TEXT_DELIVERY_RANK[current];
}

/** Twilio's ErrorCode, kept only when it is a plain number. */
export function textDeliveryErrorCode(value: string | null | undefined): string | null {
  const code = value?.trim() ?? "";
  return /^\d{1,6}$/.test(code) ? code : null;
}

export type RelayAlertKind =
  | "new_ticket"
  | "client_message"
  | "pending_text"
  | "unmatched_text"
  | "bank_document"
  | "notion_check";

/** What happened, with nothing about who or what they wrote. */
const relayFallbackNotices: Record<RelayAlertKind, { subject: string; notice: string }> = {
  new_ticket: { subject: "New ticket", notice: "A client opened a new ticket." },
  client_message: { subject: "New client message", notice: "A client sent a new message on a ticket." },
  pending_text: { subject: "New text in your Inbox", notice: "A client sent a text that is waiting in your Inbox." },
  unmatched_text: {
    subject: "New unmatched text",
    notice: "A text arrived from a number that isn't saved to any client.",
  },
  bank_document: { subject: "Bank document received", notice: "A client sent a bank document." },
  notion_check: { subject: "Check Notion", notice: "A ticket's Notion task may not have been made or linked." },
};

/** US and E.164 phone numbers; the leading group stands in for a lookbehind. */
const PHONE_IN_ALERT = /(^|[^\w+])(?:(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}|\+[\d\s().-]{8,20}\d)(?!\w)/g;
/** The start of a number the excerpt cut off. */
const CUT_PHONE_IN_ALERT = /(^|[^\w+])(?:\+|\(?\d)[\d\s().-]{2,}…$/;

function withoutPhoneNumbers(line: string): string {
  return line.replace(PHONE_IN_ALERT, "$1[phone number]").replace(CUT_PHONE_IN_ALERT, "$1[…]");
}

/**
 * A Relay alert as a fallback channel may carry it. Email keeps the
 * alert's own lines without phone numbers, which `/privacy` excludes from
 * sharing with service providers. Discord gets only a generic notice.
 * Neither says why the text wasn't sent (that could be an opt-out).
 */
export function relayFallbackContent(
  channel: RelayFallbackChannel,
  kind: RelayAlertKind,
  lines: string[],
): { subject: string; text: string } {
  const { subject, notice } = relayFallbackNotices[kind];
  const generic = channel === "discord" || kind === "unmatched_text" || lines.length === 0;
  return { subject, text: generic ? notice : lines.map(withoutPhoneNumbers).join("\n") };
}
