/**
 * The ticket desk: the one module every Ticket event goes through. It owns
 * the Ticket state and notification rules; routes authenticate, validate
 * input and hand the event here. It depends only on its ports, so tests
 * drive it with the in-memory fakes in `testing.ts`.
 */
import { ticketStatusLabels, validateAttachmentSelection } from "@/lib/crm";
import {
  LEGAL_CONTACT_EMAIL,
  LEGAL_ENTITY_NAME,
  SMS_BUSINESS_NUMBER,
} from "@/data/contact";
import type {
  ClientTextAuthorization,
  DeliveryClaim,
  DeliveryOutcome,
  DeskEmail,
  EmailAudience,
  DeskPorts,
  DeskTicket,
  OutboundSms,
  SmsGateway,
  TextContact,
  ClaimSendState,
  ClientTextConfirmation,
  ConversationTextConfirmation,
  FollowUpTriage,
  NotionTaskCreateClaim,
  RelayAlert,
  TicketFollowUp,
  TicketStore,
  TriageEmailSummary,
  UnmatchedText,
  UnmatchedTextOutcome,
  SeenTexts,
} from "@/lib/ticketDesk/ports";
import {
  adminConversationUrl,
  adminInboxUrl,
  adminTicketUrl,
  adminUnmatchedTextsUrl,
  consentKeyword,
  inboundKeyword,
  type CarrierKeyword,
  formatClientTextAlert,
  formatRelayAlert,
  formatUnmatchedAlert,
  formatBankDocumentAlert,
  adminBankDocumentsUrl,
  kylePhoneAutoAnswer,
  messagesClient,
  newTicketAlertText,
  parseTextDeliveryStatus,
  providerOutcomeUncertain,
  textDeliveryErrorCode,
  textStatusCallbackUrl,
  relayTriageFlags,
  sendsRelayAlert,
  textBodyWithMedia,
  textTicketTitle,
} from "@/lib/ticketDesk/rules";
import { errorSummary } from "@/lib/safeError";
import { planTicketStatusChange } from "@/lib/ticketStatus";
import {
  assessBillability,
  formatTriageNote,
  resolveTriagedCategory,
  resolveTriagedPriority,
} from "@/lib/ticketTriage";
import type {
  BillingType,
  TicketChannel,
  TicketMessageVisibility,
  TicketStatus,
} from "@/types/crm";

export interface DeskAuthor {
  id: string;
  email: string;
}

export interface PortalTicketInput {
  organization: { id: string; name: string; billingType: BillingType | null };
  author: DeskAuthor;
  title: string;
  description: string;
  files?: File[];
}

export interface LoggedTicketInput {
  organization: { id: string; name: string; billingType: BillingType | null };
  /** Kyle, who logged it. Not the Ticket's author: a Logged ticket has none. */
  loggedBy: DeskAuthor;
  title: string;
  /** The client's text, as Kyle shared or pasted it. */
  sharedText: string;
}

export interface CreatedTicket {
  ticket: DeskTicket;
  /**
   * Triage, the Notion task and Kyle's Relay alert. Run it after the response is sent (Next's
   * `after()`); it never throws.
   */
  followUp: () => Promise<void>;
}

export type PortalTicketResult =
  | (CreatedTicket & {
      status: "created";
      /**
       * The Ticket was saved and its follow-up still runs, but uploading
       * its attachments failed. The failure is logged without content.
       */
      attachmentsFailed: boolean;
    })
  /** The attachments break the per-ticket limits; nothing was saved. */
  | { status: "invalid_attachments"; error: string };

export interface ReplyInput {
  ticketId: string;
  author: DeskAuthor;
  body: string;
  channel: TicketChannel;
  files?: File[];
  /** Provider message ID (email Message-ID), so retries post once. */
  externalMessageId?: string | null;
}

export interface KyleReplyInput extends ReplyInput {
  visibility: TicketMessageVisibility;
}

export type ReplyResult =
  | {
      status: "posted";
      messageId: string;
      /**
       * The reply was saved and its follow-up ran, but uploading its
       * attachments failed. The failure is logged without content.
       */
      attachmentsFailed: boolean;
    }
  | { status: "duplicate"; messageId: string }
  | { status: "not_found" }
  /** The attachments break the per-reply limits; nothing was saved. */
  | { status: "invalid_attachments"; error: string };

export interface SetTicketStateInput {
  ticketId: string;
  /** Unvalidated; anything but the three Ticket states is rejected. */
  status: unknown;
  /** Who changed it; null for a change that came from Notion. */
  actorId: string | null;
  /**
   * The Ticket's revision when the caller read it. If the Ticket changed
   * since (a client reopened it, say), nothing is applied: `conflict`.
   */
  expectedRevision?: string;
}

export type SetTicketStateResult =
  | { status: "changed"; from: TicketStatus; to: TicketStatus }
  | { status: "unchanged" }
  | { status: "invalid" }
  | { status: "not_found" }
  | { status: "conflict" };

/**
 * How many times a client text is routed again when its number is saved,
 * removed or moved to another client between the lookup and the write.
 */
const MAX_ROUTING_ATTEMPTS = 3;

/** Resets one claim holder runs when client reopens keep asking for another. */
const MAX_NOTION_RESET_ROUNDS = 3;
/**
 * A Notion task create claimed this long ago with no task linked belongs to
 * a request that died (longer than any request runs): its outcome is
 * unknown, so Kyle is told instead of creating a second task. The same
 * lease as follow-up and reset claims.
 */
const NOTION_CREATE_LEASE_MS = 10 * 60 * 1000;
/** The first try plus three automatic retries of a Done notice. */
const MAX_DONE_NOTICE_ATTEMPTS = 4;
const DONE_NOTICE_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Keeps the sweep from retrying a notice the same cron run just failed to send. */
const DONE_NOTICE_RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_DONE_NOTICES_PER_SWEEP = 20;
/** How long a status no text got yet is kept: a SID is saved within seconds, or never. */
const STAGED_TEXT_DELIVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/*
 * Every text a client can get from the Business number. Each names the
 * brand, because carriers check the campaign's sample messages against
 * what is sent. Kyle's own texted replies on a Ticket are sent as he wrote
 * them. A client's text gets no automated reply.
 */

/** Sent once to each contact number saved during Client setup. */
export const WELCOME_TEXT =
  "KYGR Solutions: This is Kyle's business line. Text here anytime and I'll track it. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";

/** The single Done notice for a Text Ticket, sent instead of the Done email. */
export function doneText(ticketNumber: number): string {
  return `KYGR Solutions: I've finished ticket #${ticketNumber}. Reply here if anything still needs work.`;
}

/*
 * The replies to carrier keywords. Twilio sends these, not the desk: the
 * Messaging Service always answers STOP, START and HELP itself (the keywords
 * are reserved) and blocks every send after STOP, so a desk reply would be a
 * second confirmation or fail. Kyle pastes these into the Messaging
 * Service's Advanced Opt-Out settings (docs/domain/texting.md, "Texting
 * opt-out and the welcome text"); they live here so the copy has one home and
 * a test.
 */

/** Twilio Advanced Opt-Out: the Opt-Out (STOP) confirmation. */
export const TEXT_STOP_REPLY =
  "KYGR Solutions: You're unsubscribed and will get no more texts from this number. Reply START to resubscribe.";

/** Twilio Advanced Opt-Out: the Opt-In (START) confirmation. */
export const TEXT_START_REPLY =
  "KYGR Solutions: You're resubscribed. Text here anytime. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";

/** Twilio Advanced Opt-Out: the Help (HELP, INFO) reply. */
export const TEXT_HELP_REPLY = `${LEGAL_ENTITY_NAME}: Kyle's business line. For help, text ${SMS_BUSINESS_NUMBER} or email ${LEGAL_CONTACT_EMAIL}. Msg & data rates may apply. Reply STOP to opt out.`;

/** What happened to one Relay alert (see `sendRelayAlert`). */
type RelayAlertOutcome = "sent" | "failed" | "uncertain" | "not_due";

/**
 * A text the desk tried to send. `not_sent` covers a disabled gateway (no
 * A2P approval yet) and a failed send; the failure is logged. `texting_off`
 * means the number is saved with texting turned off in Client setup.
 */
export type SendTextResult =
  | { status: "sent" }
  | { status: "opted_out" }
  | { status: "texting_off" }
  /** `failed`: the gateway errored (worth retrying), not merely disabled. */
  | { status: "not_sent"; failed?: true };

/** `no_consent`: the number has no recorded SMS consent, so no welcome text. */
export type ResendWelcomeTextResult = SendTextResult | { status: "no_consent" };

export type WelcomeTextResult = ResendWelcomeTextResult | { status: "already_sent" };

export interface ClientTextInput {
  /** Sender number in E.164, as the SMS provider reports it. */
  from: string;
  /** The Business number it was sent to (E.164), when the provider says. */
  to?: string | null;
  body: string;
  /** Provider message ID (Twilio MessageSid), so retries open nothing twice. */
  providerMessageId: string;
  /** Images and other media attached (MMS); noted but not stored. */
  mediaCount: number;
  /** What the provider did with this text as a keyword (Twilio `OptOutType`). */
  optOutType?: CarrierKeyword | null;
}

export type ClientTextResult =
  /** No Open or Waiting-on-client Ticket but Logged ones: a Pending text in the client's conversation. */
  | { status: "pending"; organizationId: string; conversationMessageId: string }
  /** It joined the client's Open or Waiting-on-client Ticket (never a Logged one). */
  | { status: "joined"; ticket: DeskTicket; messageId: string }
  | { status: "duplicate" }
  /** A number not saved to any client: an Unmatched text, not a Ticket. */
  | { status: "unmatched"; unmatchedText: UnmatchedText }
  /** Kyle's own phone: never a client text (see `receiveKylePhoneText`). */
  | { status: "personal_number" }
  /** STOP and START set or clear the number's opt-out; HELP gets a contact reply. */
  | { status: "carrier_keyword"; keyword: CarrierKeyword };

export interface KylePhoneTextInput {
  body: string;
  /** Provider message ID (Twilio MessageSid), so a retry answers nothing twice. */
  providerMessageId: string;
  /** What the provider did with this text as a keyword (Twilio `OptOutType`). */
  optOutType?: CarrierKeyword | null;
}

export type KylePhoneTextResult =
  /** Claimed and answered once with the Inbox link; nothing was relayed. */
  | { status: "auto_answered" }
  /**
   * Claimed, but the auto-answer didn't go out (the gateway isn't live,
   * Kyle's phone opted out or has texting off, or the send failed). It is
   * not tried again.
   */
  | { status: "auto_answer_not_sent" }
  /** STOP, START or HELP from Kyle's phone: handled as a keyword. */
  | { status: "carrier_keyword"; keyword: CarrierKeyword }
  /** Already claimed (a retried webhook): nothing is sent again. */
  | { status: "duplicate" };

/**
 * A Ticket's Notion task whose create may have happened but isn't linked
 * (Notion's answer was lost, or saving the link failed): it is never
 * created again, so Kyle checks by hand.
 */
export function notionTaskUncertainNotice(ticketNumber: number): string {
  return `Check Notion: the task for #${ticketNumber} may not have been made or linked. Add it by hand if it's missing.`;
}

export interface AssignUnmatchedTextInput {
  unmatchedTextId: string;
  organization: { id: string; name: string; billingType: BillingType | null };
  /** The contact the number is saved to. */
  contactName: string;
}

export type AssignUnmatchedTextResult =
  | {
      status: "assigned";
      /** The client whose conversation now holds the texts as Pending texts. */
      organizationId: string;
      /** How many held texts moved. */
      moved: number;
      /** The welcome text, if the number was newly saved; run it after the response. */
      followUp: () => Promise<void>;
    }
  | { status: "not_found" }
  | {
      status: "already_resolved";
      outcome: Exclude<UnmatchedTextOutcome, "pending">;
      /**
       * Resumes what an earlier assignment still owes (its welcome text, or
       * an older Ticket-opening assignment's follow-up); run it after the response.
       */
      followUp?: () => Promise<void>;
    }
  /** The number is saved to another client already. */
  | { status: "number_taken" };

export type IgnoreUnmatchedTextResult =
  | { status: "ignored" }
  | { status: "not_found" }
  | { status: "already_resolved"; outcome: Exclude<UnmatchedTextOutcome, "pending"> };

/** What one Notion sync run did (no Ticket content). */
export interface NotionSyncResult {
  checked: number;
  /** Tickets set to Done because their task is Done in Notion. */
  done: number;
  /** Tasks set back to To do after an earlier attempt failed. */
  reopened: number;
  errors: number;
}

export interface ConversationReplyInput {
  organizationId: string;
  author: DeskAuthor;
  body: string;
  /** Made once per draft by the reply box, so a double-submit sends once. */
  requestId: string;
  /**
   * The number the reply box showed. If another number has texted since,
   * nothing is sent (`number_changed`), so the reply never goes to a number
   * Kyle didn't see. Omitted or null skips the check.
   */
  expectedTo?: string | null;
  /** The client texts the page showed. Missing or null is refused (`stale_view`). */
  seen?: SeenTexts | null;
}

/** Why a quick reply wasn't sent. There is no email fallback. */
export type ConversationReplyNotSentReason =
  | "no_number"
  | "opted_out"
  | "texting_off"
  | "gateway_off"
  | "failed";

export type ConversationReplyResult =
  /** `uncertain`: the gateway timed out, so it may have gone out; it is kept as sent. */
  | { status: "sent"; conversationMessageId: string; to: string; uncertain?: true }
  /** The same request again (a double-submit) after it was sent: nothing new was sent. */
  | { status: "duplicate"; conversationMessageId: string }
  /** The same request again while the first is still sending: nothing new was sent. */
  | { status: "in_flight"; conversationMessageId: string }
  /**
   * The same request again, but whether the first went out is unknown (it
   * timed out, or its request died before recording it). Nothing new was
   * sent; Kyle checks the conversation before sending again.
   */
  | { status: "unknown"; conversationMessageId: string }
  /** The requestId was used for a different text, or by another client. Nothing was sent. */
  | { status: "conflict" }
  /** Another number texted after the page showed the reply's number. Nothing was sent. */
  | { status: "number_changed"; to: string }
  /** The page's view of the conversation is missing or out of date. Nothing was sent. */
  | { status: "stale_view" }
  | { status: "not_sent"; reason: ConversationReplyNotSentReason };

/** What Kyle reads when a quick reply couldn't go out (first person: Kyle). */
export const conversationReplyNotSentReasons: Record<ConversationReplyNotSentReason, string> = {
  no_number:
    "Not sent: the number that last texted me isn't saved to this client anymore.",
  opted_out: "Not sent: this number texted STOP. I can text it again only after they text START.",
  texting_off: "Not sent: texting is turned off for this number in Client setup.",
  gateway_off: "Not sent: texting isn't switched on for the site yet, so nothing went out.",
  failed: "Not sent: Twilio refused the text. Try again in a moment, or reach them another way.",
};

/**
 * What Kyle reads when a quick reply or Try again was held back because an
 * earlier submit of it is unaccounted for, or the draft or number changed
 * (first person: Kyle). Nothing new was sent in any of these.
 */
export const conversationReplyHeldMessages: Record<
  "in_flight" | "unknown" | "conflict" | "number_changed" | "stale_view",
  string
> = {
  in_flight: "Still sending this text. Refresh in a moment to see how it went.",
  unknown:
    "Status unknown: I can't tell whether this text went out. Refresh to check the conversation before sending it again.",
  conflict: "Not sent: this draft was already used for a different text. Refresh the page and send it again.",
  number_changed: "Not sent: a new text arrived from another number. Refresh, check the number and send again.",
  stale_view: "Not sent: this conversation is out of date. Check the latest texts (reload the page if needed) and send again.",
};

/** What Kyle reads when No reply needed, Convert or Add to Ticket was refused as `stale_view`. */
export const staleTextsMessage =
  "Nothing changed: this conversation is out of date. Check the latest texts (reload the page if needed) and try again.";

export interface TextRetryInput {
  organizationId: string;
  /** The failed or undelivered outbound text. */
  conversationMessageId: string;
  author: DeskAuthor;
}

export type TextRetryResult =
  | ConversationReplyResult
  /** No such outbound text for this client. */
  | { status: "not_found" }
  /** It hasn't failed, so there is nothing to try again. */
  | { status: "not_retryable" };

export interface ReplyDeliveryRetryInput {
  ticketId: string;
  /** Kyle's reply whose delivery failed. */
  messageId: string;
  author: DeskAuthor;
}

export type ReplyDeliveryRetryResult =
  | { status: "sent" }
  /** It failed again; it can be tried once more. */
  | { status: "failed" }
  /** There is nobody left to send it to. */
  | { status: "no_recipients" }
  /** Another retry is sending it right now. */
  | { status: "in_flight" }
  /** No recorded delivery for that message on this Ticket. */
  | { status: "not_found" }
  | { status: "not_retryable" };

/**
 * `unavailable`: this client can't be texted (no number, opted out, texting
 * off, gateway disabled). `failed`: a check or the send definitely failed.
 */
type ClientTextOutcome = "sent" | "unavailable" | "failed" | "uncertain";

/** A Twilio status callback, as the route parsed it (unvalidated). */
export interface TextDeliveryInput {
  providerMessageId: string;
  /** Twilio's MessageStatus. */
  status: string;
  /** Twilio's ErrorCode, if any. */
  errorCode: string | null;
}

export type TextDeliveryResult =
  /** `stale`: not ahead of the saved status (late or repeated); nothing written. */
  | { status: "applied" | "stale" }
  /**
   * No outbound text has that MessageSid yet (Twilio posted before the
   * desk saved it): kept, and applied once the SID is saved.
   */
  | { status: "staged" }
  /** A MessageStatus delivery doesn't track (e.g. `receiving`). */
  | { status: "ignored" };

export type DismissPendingTextsResult =
  | { status: "archived" }
  /** Nothing left pending in the group: already archived, answered or converted. */
  | { status: "already_handled" }
  | { status: "not_found" }
  | { status: "stale_view" };

export interface ConvertPendingTextsInput {
  organizationId: string;
  pendingGroupId: string;
  /** Kyle's edited title; blank or null uses the first text's first line. */
  title: string | null;
  /** Kyle, who converted it (not the Ticket's author: a Text Ticket has none). */
  actor: DeskAuthor;
  /** The client texts the page showed. Missing or null is refused (`stale_view`). */
  seen?: SeenTexts | null;
}

export type ConvertPendingTextsResult =
  | {
      status: "converted";
      ticket: DeskTicket;
      /** Triage and the Notion task; run it after the response. Never throws. */
      followUp: () => Promise<void>;
    }
  | {
      /**
       * Nothing left to convert: the group is in a Ticket already (a
       * double-submit, or Add to Ticket got there first). `followUp`
       * resumes an earlier convert's unfinished triage or Notion task.
       */
      status: "already_in_ticket";
      ticketId: string;
      followUp?: () => Promise<void>;
    }
  | { status: "not_found" }
  /** The group has texts the page didn't show. Nothing moved. */
  | { status: "stale_view" };

export interface AttachPendingTextsInput {
  organizationId: string;
  pendingGroupId: string;
  /** The client's Ticket to add the texts to. */
  ticketId: string;
  /** The client texts the page showed. Missing or null is refused (`stale_view`). */
  seen?: SeenTexts | null;
}

export type AttachPendingTextsResult =
  | { status: "attached"; ticketId: string; reopened: boolean }
  /** Nothing left to add: the group is in a Ticket already. */
  | { status: "already_in_ticket"; ticketId: string }
  | { status: "not_found" }
  /** No such Ticket, or it is another client's. */
  | { status: "ticket_not_found" }
  /** The group has texts the page didn't show. Nothing moved. */
  | { status: "stale_view" };

export type TicketDesk = ReturnType<typeof createTicketDesk>;

/**
 * Failures are logged without content: the operation, the error's name and
 * any allowlisted status or code (`errorSummary`), never a message, a
 * database detail or a provider response that could echo a number or text.
 */
function logFailure(what: string) {
  return (error: unknown) => {
    console.error(`[ticket-desk] ${what}:`, errorSummary(error));
  };
}

function logNotionFailure(what: string) {
  return logFailure(`Notion ${what} failed`);
}

/** The opt-out or texting-switch lookup failed: the provider was never called, so nothing went out. */
class PreSendCheckFailed extends Error {
  constructor(cause: unknown) {
    super("text eligibility check failed", { cause });
    this.name = "PreSendCheckFailed";
  }
}

/** Whether a failed send may still have gone out: only once the provider was called. */
function sendMayHaveGoneOut(error: unknown): boolean {
  return !(error instanceof PreSendCheckFailed) && providerOutcomeUncertain(error);
}

/**
 * The SMS gateway as the desk sees it: nothing reaches a number that texted
 * STOP (until START) or is saved with texting turned off. Every desk text
 * goes through this, so a new kind of text (Done notices, alerts) can't
 * skip either check.
 */
function withOptOuts(gateway: SmsGateway, store: TicketStore) {
  return {
    async send(message: OutboundSms) {
      let optedOut: boolean;
      let textingOff: boolean;
      try {
        optedOut = await store.isTextOptedOut(message.to);
        textingOff = !optedOut && (await store.isTextingDisabled(message.to));
      } catch (error) {
        throw new PreSendCheckFailed(error);
      }
      if (optedOut) {
        console.info("[ticket-desk] text to an opted-out number suppressed");
        return { providerMessageId: null, optedOut: true, textingOff: false };
      }
      if (textingOff) {
        console.info("[ticket-desk] text to a number with texting off suppressed");
        return { providerMessageId: null, optedOut: false, textingOff: true };
      }
      return { ...(await gateway.send(message)), optedOut: false, textingOff: false };
    },
  } satisfies SmsGateway;
}

export function createTicketDesk(ports: DeskPorts) {
  const { store, mailer, notion, triage, clock, config } = ports;
  const sms = withOptOuts(ports.sms, store);

  const nowIso = () => clock.now().toISOString();
  const statusCallbackUrl = textStatusCallbackUrl(config.siteUrl);

  /** Send a text unless the number opted out. Never throws. */
  async function sendText(message: { to: string; body: string }): Promise<SendTextResult> {
    try {
      const { providerMessageId, optedOut, textingOff } = await sms.send(message);
      if (optedOut) return { status: "opted_out" };
      if (textingOff) return { status: "texting_off" };
      return providerMessageId ? { status: "sent" } : { status: "not_sent" };
    } catch (error) {
      logFailure("text failed")(error);
      return { status: "not_sent", failed: true };
    }
  }

  /**
   * Why the number may not get the welcome text, or null when it has
   * recorded SMS consent. Only the welcome text asks this. Never throws,
   * and logs nothing about the answer.
   */
  async function welcomeRefusal(phoneE164: string): Promise<ResendWelcomeTextResult | null> {
    try {
      const consent = await store.getSmsConsentStatus(phoneE164);
      if (consent === "opted_in") return null;
      if (consent === "opted_out") return { status: "opted_out" };
      if (await store.isTextingDisabled(phoneE164)) return { status: "texting_off" };
      return { status: "no_consent" };
    } catch (error) {
      logFailure("welcome text check failed")(error);
      return { status: "not_sent", failed: true };
    }
  }

  /**
   * STOP, START and HELP from any number. STOP-type and START-type keywords
   * are recorded as consent events (`sms_consents`); HELP records nothing.
   * The desk sends no reply: Twilio's Messaging Service answers all three
   * (see TEXT_STOP_REPLY). The claim and the consent row commit together,
   * so a retry records the keyword once, and a failure leaves nothing for
   * the retry to skip.
   */
  async function handleCarrierKeyword(
    input: ClientTextInput,
    keyword: CarrierKeyword,
  ): Promise<ClientTextResult> {
    const recorded = await store.recordTextKeyword({
      claim: { providerMessageId: input.providerMessageId, fromNumber: input.from, receivedAt: nowIso() },
      consent:
        keyword === "help"
          ? null
          : { consent: keyword === "start", keyword: consentKeyword(input.body, keyword) },
    });
    return recorded ? { status: "carrier_keyword", keyword } : { status: "duplicate" };
  }

  /**
   * The carrier keyword an inbound text is handled as, if any (see
   * `inboundKeyword`). A "yes" Twilio took as an opt-in is one only while
   * the number is opted out. A retry may read the other state, but every
   * path claims the same MessageSid, so it is a duplicate either way. A
   * failed lookup throws so the provider retries.
   */
  async function keywordFor(input: ClientTextInput): Promise<CarrierKeyword | null> {
    const keyword = inboundKeyword(input);
    if (keyword !== "start_if_opted_out") return keyword;
    return (await store.isTextOptedOut(input.from)) ? "start" : null;
  }

  /**
   * Email the client contacts, one email per audience: portal members may
   * reply by email; direct contacts (no portal account) are told to text
   * or email Kyle instead, since inbound email would refuse their reply.
   * `exclude` (a reply's author) never gets a copy, whatever its case.
   * Audiences in `alreadyEmailed` are skipped and stay in the outcome.
   * Failures are logged and returned, never thrown: a failed lookup or any
   * failed audience leaves the outcome failed (uncertain when an email may
   * have gone out). A reply's email names the files stored with its
   * message, read here so a retry names the same ones. When they can't be
   * read, a retryable reply fails; a copy nobody retries goes without them.
   */
  async function emailClients(
    ticket: DeskTicket,
    email:
      | { kind: "reply"; authorEmail: string; body: string; messageId: string; retryable: boolean }
      | { kind: "done" },
    exclude?: string,
    alreadyEmailed: EmailAudience[] = [],
  ): Promise<DeliveryOutcome> {
    const emailedAudiences = [...alreadyEmailed];
    let recipients;
    try {
      recipients = await store.listClientEmails(ticket.organizationId);
    } catch (error) {
      logFailure(`${email.kind} email recipients lookup failed`)(error);
      return { status: "failed", failure: "recipients_lookup", emailedAudiences };
    }
    const excluded = exclude?.trim().toLowerCase();
    const keep = (list: string[]) =>
      list.filter((address) => address.trim().toLowerCase() !== excluded);
    const audiences: Array<[DeskEmail["audience"], string[]]> = [
      ["portal", keep(recipients.portalMembers)],
      ["direct", keep(recipients.directContacts)],
    ];
    let attachmentNames: string[] = [];
    if (email.kind === "reply" && audiences.some(([audience, to]) => to.length > 0 && !emailedAudiences.includes(audience))) {
      try {
        attachmentNames = await store.listReplyAttachmentNames({
          ticketId: ticket.id,
          organizationId: ticket.organizationId,
          messageId: email.messageId,
        });
      } catch (error) {
        logFailure("reply attachments lookup failed")(error);
        if (email.retryable) return { status: "failed", failure: "email", emailedAudiences };
      }
    }
    let failed = false;
    let uncertain = false;
    for (const [audience, to] of audiences) {
      if (to.length === 0 || emailedAudiences.includes(audience)) continue;
      try {
        await mailer.send(
          email.kind === "reply"
            ? {
                kind: "reply",
                authorEmail: email.authorEmail,
                body: email.body,
                ...(attachmentNames.length > 0 ? { attachmentNames } : {}),
                to,
                audience,
                ticket,
              }
            : { kind: "done", to, audience, ticket },
        );
        emailedAudiences.push(audience);
      } catch (error) {
        failed = true;
        if (providerOutcomeUncertain(error)) uncertain = true;
        logFailure(`${email.kind} email failed`)(error);
      }
    }
    if (failed) return { status: uncertain ? "uncertain" : "failed", failure: "email", emailedAudiences };
    return { status: emailedAudiences.length > 0 ? "sent" : "no_recipients", failure: null, emailedAudiences };
  }

  /**
   * Run triage on a new Ticket and record it: priority and category on the
   * Ticket, the full analysis as an internal note. Returns null on any
   * failure — triage must never block a Ticket.
   */
  async function runTriage(
    ticket: DeskTicket,
    billingType: BillingType | null,
    attachmentNames: string[],
  ): Promise<TriageEmailSummary | null> {
    return (await triageTicket(ticket, billingType, attachmentNames)).summary;
  }

  /**
   * `runTriage`, also saying whether triage is settled. `complete` is false
   * when it failed (the provider threw, or saving it did) and the Ticket
   * wasn't marked triaged: a follow-up then stays open and runs it again.
   * Triage that is switched off or returned nothing is complete.
   */
  async function triageTicket(
    ticket: DeskTicket,
    billingType: BillingType | null,
    attachmentNames: string[],
    /**
     * Saves what a follow-up needs from triage (`ticket_follow_ups.triage`)
     * before the Ticket is marked triaged, so a resume never finds it
     * triaged without its summary and flags. If it throws, triage counts as
     * failed and the Ticket isn't marked.
     */
    persist?: (summary: TriageEmailSummary) => Promise<void>,
  ): Promise<{ summary: TriageEmailSummary | null; complete: boolean }> {
    try {
      const analysis = await triage.analyze({ ticket, billingType, attachmentNames });
      if (!analysis) return { summary: null, complete: true };
      const result = analysis.triage;

      const appliedPriority = resolveTriagedPriority(ticket.priority, result.suggested_priority);
      const appliedCategory = resolveTriagedCategory(
        ticket.category,
        result.suggested_category,
        result.category_confidence,
      );

      const summary: TriageEmailSummary = {
        summary: result.summary,
        appliedPriority,
        appliedCategory,
        missingInfo: result.missing_info,
        clarifyingQuestions: result.clarifying_questions,
        workScope: result.work_scope,
        billingAssessment: assessBillability(billingType, result.work_scope),
        likelyOutOfScope: analysis.hasScope ? result.likely_out_of_scope : null,
      };
      if (persist) await persist(summary);

      // The note and alert must not claim a priority that was never saved.
      const saved = await store.updateTicket(ticket.id, {
        priority: appliedPriority,
        category: appliedCategory,
        aiTriagedAt: nowIso(),
      });
      if (!saved) return { summary: null, complete: false };

      // Internal note; last activity is intentionally not bumped.
      await store
        .addMessage({
          ticketId: ticket.id,
          organizationId: ticket.organizationId,
          authorId: null,
          visibility: "internal",
          channel: ticket.channel,
          isSystem: true,
          body: formatTriageNote(result, {
            clientPriority: ticket.priority,
            clientCategory: ticket.category,
            appliedPriority,
            appliedCategory,
            billingType,
            hasProjectScope: analysis.hasScope,
          }),
          createdAt: nowIso(),
        })
        .catch(logFailure("triage note insert failed"));

      return { summary, complete: true };
    } catch (error) {
      logFailure("triage failed")(error);
      return { summary: null, complete: false };
    }
  }

  /**
   * Kyle's reply on a Ticket a client texted into (or a Text Ticket's Done
   * notice) goes to the client as
   * a text from the Business number, to whoever last texted about it. The
   * send is authorized in one database call (`authorizeClientText`): under
   * the number's lock, the number must still be saved to the Ticket's
   * client with texting on and not opted out, and the send is recorded. A
   * reassignment, removal, texting-off or STOP can't slip in between
   * separate checks. Immediately before the gateway call the same checks
   * run again under the same lock (`confirmClientText`), so a change that
   * landed after the authorization still stops the text; a confirmed send
   * holds a short reservation that Client setup can't remove the number
   * or turn its texting off under. Anything else (a former contact, a
   * number now saved to another client, a failed lookup, re-check or
   * send) returns why not, so the caller emails instead, never skips.
   * Residual: the reservation can't stop a STOP (Twilio blocks sends once
   * it has processed one), and carrier delivery after Twilio accepts the
   * text is asynchronous.
   */
  async function textReplyToClient(
    ticket: DeskTicket,
    body: string,
    kind: "reply" | "done",
    /** A reply's Ticket message: a sent reply is saved in the client's conversation. */
    reply?: { messageId: string; authorId: string },
  ): Promise<ClientTextOutcome> {
    let authorization: ClientTextAuthorization;
    try {
      authorization = await store.authorizeClientText({
        ticketId: ticket.id,
        organizationId: ticket.organizationId,
        kind,
        at: nowIso(),
      });
    } catch (error) {
      logFailure(`text authorization failed for ticket #${ticket.number}; emailing`)(error);
      return "failed";
    }
    if (authorization.status !== "authorized") {
      console.info(
        `[ticket-desk] text on ticket #${ticket.number} not authorized (${authorization.status}); emailing`,
      );
      return "unavailable";
    }
    let confirmation: ClientTextConfirmation;
    try {
      confirmation = await store.confirmClientText({
        outboundId: authorization.outboundId,
        organizationId: ticket.organizationId,
      });
    } catch (error) {
      logFailure(`text re-check failed for ticket #${ticket.number}; emailing`)(error);
      return "failed";
    }
    if (confirmation.status !== "confirmed") {
      console.info(
        `[ticket-desk] text on ticket #${ticket.number} stopped at the re-check (${confirmation.status}); emailing`,
      );
      return "unavailable";
    }
    let providerMessageId: string | null = null;
    let notSent: ClientTextOutcome = "unavailable";
    try {
      // The raw gateway: the re-check above checked the opt-out and
      // texting switch under the number's lock, and re-reading them here,
      // outside it, is the race it closes.
      // A reply asks for delivery status callbacks: Kyle sees whether it arrived.
      ({ providerMessageId } = await ports.sms.send(
        reply ? { to: confirmation.to, body, statusCallbackUrl } : { to: confirmation.to, body },
      ));
    } catch (error) {
      logFailure(`text failed on ticket #${ticket.number}; emailing`)(error);
      notSent = providerOutcomeUncertain(error) ? "uncertain" : "failed";
    }
    if (reply) {
      const record = {
        outboundId: authorization.outboundId,
        providerMessageId,
        ticketId: ticket.id,
        ticketMessageId: reply.messageId,
        organizationId: ticket.organizationId,
        body,
        authorId: reply.authorId,
        fromNumber: config.businessNumber,
        at: nowIso(),
      };
      // A sent reply missing from the conversation would never show its
      // delivery status: one more try before giving up (logged).
      await store
        .recordTicketReplyText(record)
        .catch(async (error: unknown) => {
          logFailure("ticket reply text record failed; retrying")(error);
          await store.recordTicketReplyText(record);
        })
        .catch(logFailure("ticket reply text record failed"));
    } else {
      await store
        .recordClientTextResult(authorization.outboundId, providerMessageId)
        .catch(logFailure("client text result record failed"));
    }
    if (!providerMessageId) {
      console.warn(`[ticket-desk] text not sent on ticket #${ticket.number}; emailing`);
      return notSent;
    }
    return "sent";
  }

  /**
   * Give a new Ticket its Notion task (ADR-0001), at most once, even when
   * Notion's answer is lost. The create is claimed right before the Notion
   * call (`startNotionTaskCreate`) and the claim is only given back when
   * Notion refused it, so nothing was made:
   * - made, but saving the link failed: the task's ID is kept on the claim
   *   and a later run links it; Notion is never asked again;
   * - a timeout or lost connection (it may exist): Kyle is told once;
   * - a claim another request still holds: left for a later run;
   * - a claim whose request died (past the lease, no task ID): unknown, so
   *   Kyle is told once.
   * A Notion failure never undoes the Ticket. Returns false only when the
   * task is still owed (a follow-up then stays open); true when it exists,
   * was made, sync is off, or Kyle was told to check.
   */
  /**
   * Record what became of a claimed quick reply or Try again, trying once
   * more if the write fails. Returns false when both tries failed (logged).
   */
  async function finishClaim(
    claim: { conversationMessageId: string },
    outcome: "sent" | "uncertain" | "not_sent",
    providerMessageId: string | null,
    what: string,
  ): Promise<boolean> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await store.finishConversationReply({
          conversationMessageId: claim.conversationMessageId,
          outcome,
          providerMessageId,
          at: nowIso(),
        });
        return true;
      } catch (error) {
        logFailure(`${what} record (${outcome}) failed, attempt ${attempt}`)(error);
      }
    }
    return false;
  }

  /**
   * Send an outbound conversation text already claimed in the store (a
   * quick reply or a Try again) and record what became of it.
   *
   * Right before the gateway call, `confirmConversationText` checks again,
   * under the number's lock, that the number is still this client's with
   * texting on and not opted out, and reserves it, so Client setup can't
   * remove or move it (or turn its texting off) while the text goes out.
   * Anything else is not sent, with its reason. A Try again whose
   * original is no longer failed at the re-check (a late `delivered`
   * callback) is withdrawn by the store and reported `not_retryable`.
   *
   * A refusal removes the claim, so the same request can try again; a
   * timeout keeps it with no MessageSid (it may have gone out). A text
   * Twilio took is reported sent even if recording it fails: the claim
   * then has no MessageSid, so its bubble reads "Status unknown", never a
   * "Not sent" that would invite a second send. A failed record of a
   * refusal leaves the claim unfinished: a resubmit reports it unknown,
   * never sent.
   */
  async function sendClaimedText(
    claim: { conversationMessageId: string; to: string; body: string },
    organizationId: string,
    what: string,
  ): Promise<ConversationReplyResult | { status: "not_retryable" }> {
    let confirmation: ConversationTextConfirmation;
    try {
      confirmation = await store.confirmConversationText({
        conversationMessageId: claim.conversationMessageId,
        organizationId,
      });
    } catch (error) {
      // Nothing reached Twilio.
      logFailure(`${what} re-check failed; not sent`)(error);
      await finishClaim(claim, "not_sent", null, what);
      return { status: "not_sent", reason: "failed" };
    }
    if (confirmation.status === "not_found") {
      // The claim is gone or already finished: nothing of ours to take back.
      console.info(`[ticket-desk] ${what} claim not found at the re-check`);
      return { status: "not_sent", reason: "failed" };
    }
    if (confirmation.status === "not_retryable") {
      // The store withdrew the retry's claim: nothing to finish.
      console.info(`[ticket-desk] ${what} withdrawn at the re-check (the original is no longer failed)`);
      return { status: "not_retryable" };
    }
    if (confirmation.status !== "confirmed") {
      console.info(`[ticket-desk] ${what} stopped at the re-check (${confirmation.status})`);
      await finishClaim(claim, "not_sent", null, what);
      return { status: "not_sent", reason: confirmation.status };
    }

    let providerMessageId: string | null;
    try {
      // The raw gateway: the re-check above checked the opt-out and
      // texting switch under the number's lock, and re-reading them here,
      // outside it, is the race it closes.
      ({ providerMessageId } = await ports.sms.send({ to: confirmation.to, body: claim.body, statusCallbackUrl }));
    } catch (error) {
      logFailure(`${what} text failed`)(error);
      if (providerOutcomeUncertain(error)) {
        await finishClaim(claim, "uncertain", null, what);
        return {
          status: "sent",
          conversationMessageId: claim.conversationMessageId,
          to: confirmation.to,
          uncertain: true,
        };
      }
      await finishClaim(claim, "not_sent", null, what);
      return { status: "not_sent", reason: "failed" };
    }
    if (!providerMessageId) {
      await finishClaim(claim, "not_sent", null, what);
      return { status: "not_sent", reason: "gateway_off" };
    }
    // It went out: report it sent whatever happens to the record.
    await finishClaim(claim, "sent", providerMessageId, what);
    return { status: "sent", conversationMessageId: claim.conversationMessageId, to: confirmation.to };
  }

  /** A repeat of a claimed request, by what became of the first. */
  function repeatedClaim(claim: { conversationMessageId: string; sendState: ClaimSendState }): ConversationReplyResult {
    switch (claim.sendState) {
      case "sent":
        return { status: "duplicate", conversationMessageId: claim.conversationMessageId };
      case "in_flight":
        return { status: "in_flight", conversationMessageId: claim.conversationMessageId };
      case "unknown":
        return { status: "unknown", conversationMessageId: claim.conversationMessageId };
    }
  }

  async function startNotionTask(ticket: DeskTicket, triageSummary: string | null): Promise<boolean> {
    try {
      if (await store.getTicketNotionTask(ticket.id)) return true;
      const claim = await store.startNotionTaskCreate(ticket.id, nowIso());
      if (claim.status === "attempted") return settleEarlierNotionCreate(ticket, claim);
      const clientPageId = await store.getOrganizationNotionClient(ticket.organizationId);
      let created: { taskId: string } | null;
      try {
        created = await notion.createTask({ ticket, triageSummary, clientPageId });
      } catch (error) {
        if (providerOutcomeUncertain(error)) {
          logNotionFailure("task create (outcome unknown)")(error);
          await tellKyleNotionCreateUncertain(ticket);
          return true;
        }
        await store.releaseNotionTaskCreate(ticket.id).catch(logNotionFailure("task create release"));
        throw error;
      }
      if (!created) {
        // Sync is off: nothing was made.
        await store.releaseNotionTaskCreate(ticket.id).catch(logNotionFailure("task create release"));
        return true;
      }
      return linkNotionTask(ticket, created.taskId);
    } catch (error) {
      logNotionFailure("task create")(error);
      return false;
    }
  }

  /**
   * Save the link to a task Notion made. If that fails the task's ID is
   * kept on the create claim, so a later run links it without asking
   * Notion again. Returns whether it is linked.
   */
  async function linkNotionTask(ticket: DeskTicket, taskId: string): Promise<boolean> {
    try {
      await store.saveTicketNotionTask({ ticketId: ticket.id, organizationId: ticket.organizationId, taskId });
      return true;
    } catch (error) {
      logNotionFailure(`task link for #${ticket.number} (task made; not created again)`)(error);
      await store
        .recordNotionTaskCreated(ticket.id, taskId)
        .catch(logNotionFailure("task ID record"));
      return false;
    }
  }

  /** An earlier create claim was found: link, wait, or tell Kyle; never create. */
  async function settleEarlierNotionCreate(
    ticket: DeskTicket,
    claim: Extract<NotionTaskCreateClaim, { status: "attempted" }>,
  ): Promise<boolean> {
    if (claim.taskId) return linkNotionTask(ticket, claim.taskId);
    if (claim.uncertainNoticed) return true;
    // Another request may still be waiting on Notion: leave it to finish.
    if (clock.now().getTime() - Date.parse(claim.attemptedAt) < NOTION_CREATE_LEASE_MS) return false;
    await tellKyleNotionCreateUncertain(ticket);
    return true;
  }

  async function tellKyleNotionCreateUncertain(ticket: DeskTicket) {
    if (await store.markNotionTaskCreateUncertain(ticket.id, nowIso())) {
      await noticeToKyle(notionTaskUncertainNotice(ticket.number));
    }
  }

  /**
   * Reset a task to To do in Notion for the marker value `read`, only as
   * the claim's holder: the claim re-checks the marker right before the
   * remote call and swaps in a token of its own, so a stale read (the
   * sync's, or a reopen's whose reset someone else already did) never
   * PATCHes Notion after a fresh Done. The claim is fenced on the task
   * revision read with the task (every Done or reset write bumps it) and
   * on the Ticket not being Done. `alreadyToDo` skips the remote call only
   * when the sync just read exactly To do. Returns whether this call reset it.
   * Throws on store errors; a Notion refusal releases the claim (the marker
   * stays for the next sync or reopen) and rethrows. A timeout keeps the
   * claim until its lease runs out (the PATCH may still land), then the
   * next sync takes it over and resets again.
   */
  async function resetNotionTask(
    task: { ticketId: string; taskId: string; resetPending: string | null; revision: number },
    alreadyToDo = false,
  ): Promise<boolean> {
    let current = task;
    let skipCall = alreadyToDo;
    let reset = false;
    // A client reopen during the claim keeps it (nobody else can claim and
    // race this call) and asks for one more reset: `again`.
    for (let round = 0; round < MAX_NOTION_RESET_ROUNDS; round += 1) {
      const token = await store.claimNotionTaskReset(current.ticketId, current.resetPending, current.revision);
      if (!token) return reset;
      if (!skipCall) {
        try {
          await notion.setTaskStatus(current.taskId, "To do");
        } catch (error) {
          // A timeout or lost connection may still land in Notion later: keep
          // the claim until its lease runs out, so no later reset finishes
          // (and lets Kyle's next Done stand) before this PATCH could land.
          // Only a refusal gives the claim back at once.
          if (!providerOutcomeUncertain(error)) {
            await store.releaseNotionTaskReset(current.ticketId, token).catch(() => undefined);
          }
          throw error;
        }
        reset = true;
      }
      if ((await store.finishNotionTaskReset(current.ticketId, token)) !== "again") return reset;
      const next = await store.getTicketNotionTask(current.ticketId);
      if (!next) return reset;
      current = next;
      // The reopen came after the read that said To do: call Notion this time.
      skipCall = false;
    }
    // Still asked again: the marker stays pending for the next sync.
    return reset;
  }

  /**
   * A Done Ticket was reopened: set its Notion task back to To do. The
   * reopen itself marked the reset as pending (in the same transaction),
   * so until it is cleared the sync never finishes the Ticket from the
   * task's old Done. If Notion fails the marker stays, and the next sync
   * or reopen does the reset.
   */
  async function reopenNotionTask(ticketId: string) {
    try {
      const task = await store.getTicketNotionTask(ticketId);
      // Nothing pending: no task, or a sync already reset it.
      if (!task || (task.resetPending === null && task.status !== "Done")) return;
      await resetNotionTask(task);
    } catch (error) {
      logNotionFailure("task reopen")(error);
    }
  }

  /**
   * Text Kyle's personal phone about a Ticket event and log the alert
   * (ADR-0002). Never for Logged tickets, except a Business-number text
   * that joins one: nobody else would see it. Failures are logged; they
   * never undo the event. Returns what happened to the alert (see
   * `sendRelayAlert`); `not_due` when none was owed.
   */
  async function relayToKyle(
    ticket: DeskTicket,
    text: string,
    messageId: string | null,
    flags: string[] = [],
    incomingChannel?: TicketChannel,
  ): Promise<RelayAlertOutcome> {
    if (incomingChannel !== "text" && !sendsRelayAlert(ticket.channel)) return "not_due";
    if (!config.kylePersonalPhone) {
      console.warn(`[ticket-desk] KYLE_PERSONAL_PHONE unset; no Relay alert for #${ticket.number}`);
      return "not_due";
    }
    return sendRelayAlert({
      ticketId: ticket.id,
      messageId,
      body: formatRelayAlert(ticket, text, flags, config.siteUrl),
    });
  }

  /**
   * Text a Relay alert to Kyle's phone. It is logged as pending before the
   * send, so it is never on his phone without a record: if the log fails,
   * nothing is sent (`failed`). Returns:
   * - `sent`: Twilio took it, or the gateway is disabled;
   * - `failed`: nothing went out (the log failed, or Twilio refused it); a
   *   follow-up retries it;
   * - `uncertain`: it may have gone out (a timeout), so it is never sent
   *   again; it stays pending;
   * - `not_due`: Kyle's phone opted out or has texting off.
   * Never throws.
   */
  async function sendRelayAlert(
    alert: Omit<RelayAlert, "providerMessageId" | "sentAt" | "pending">,
  ): Promise<RelayAlertOutcome> {
    const to = config.kylePersonalPhone;
    if (!to) return "not_due";
    let alertId: string;
    try {
      alertId = await store.startRelayAlert({ ...alert, sentAt: nowIso() });
    } catch (error) {
      logFailure("Relay alert record failed; alert not sent")(error);
      return "failed";
    }
    let sent: Awaited<ReturnType<typeof sms.send>>;
    try {
      sent = await sms.send({ to, body: alert.body });
    } catch (error) {
      if (sendMayHaveGoneOut(error)) {
        // It may be on Kyle's phone: it stays pending, and is not resent.
        logFailure("Relay alert outcome unknown")(error);
        return "uncertain";
      }
      logFailure("Relay alert failed")(error);
      await store.finishRelayAlert(alertId, null).catch(logFailure("Relay alert record failed"));
      return "failed";
    }
    if (sent.optedOut || sent.textingOff) {
      console.warn("[ticket-desk] Kyle's phone opted out; Relay alert not sent");
      await store.discardRelayAlert(alertId).catch(logFailure("Relay alert record failed"));
      return "not_due";
    }
    // If this save fails the alert stays pending in the log; it was sent.
    await store
      .finishRelayAlert(alertId, sent.providerMessageId)
      .catch(logFailure("Relay alert record failed"));
    return "sent";
  }

  /** Text Kyle a notice (not an alert: it is never logged). */
  async function noticeToKyle(body: string) {
    const to = config.kylePersonalPhone;
    if (!to) return;
    await sms.send({ to, body }).catch(logFailure("Relay notice failed"));
  }

  /**
   * Whether a delivery goes by text: anything on a Text Ticket, and Kyle's
   * reply on a Portal or Email Ticket a client has texted into. The Done
   * notice on those stays an email. `unknown` when the lookup failed.
   */
  async function goesByText(ticket: DeskTicket, kind: "reply" | "done"): Promise<boolean | "unknown"> {
    if (ticket.channel === "text") return true;
    if (kind !== "reply" || !messagesClient(ticket.channel)) return false;
    try {
      return Boolean(await store.findTextNumberForTicket(ticket.id));
    } catch (error) {
      logFailure(`text lookup failed for ticket #${ticket.number}; emailing`)(error);
      return "unknown";
    }
  }

  /**
   * The one path a reply or a Done notice takes to the client, first try
   * and retries alike: a text where `goesByText` says so, otherwise (or
   * when the text can't be sent) an email. Every guard is checked here on
   * each run. A retry after some audience was emailed only emails the
   * rest. An automatic retry stops when its text may have gone out. Never
   * throws. `byText`: a text was the intended way.
   */
  async function deliverToClient(
    ticket: DeskTicket,
    content:
      | { kind: "reply"; body: string; exclude: string; reply: { messageId: string; authorId: string } }
      | { kind: "done" },
    retry: { emailedAudiences: EmailAudience[]; automatic: boolean } = { emailedAudiences: [], automatic: false },
  ): Promise<{ outcome: DeliveryOutcome; texted: boolean; byText: boolean }> {
    if (!messagesClient(ticket.channel)) {
      return {
        outcome: { status: "cancelled", failure: null, emailedAudiences: retry.emailedAudiences },
        texted: false,
        byText: false,
      };
    }
    const route = await goesByText(ticket, content.kind);
    const byText = route === true;
    let text: ClientTextOutcome = "unavailable";
    // A failed lookup counts as a failed text, as a failed authorization does.
    if (route === "unknown" && retry.emailedAudiences.length === 0) text = "failed";
    if (byText && retry.emailedAudiences.length === 0) {
      text =
        content.kind === "reply"
          ? await textReplyToClient(ticket, content.body, "reply", content.reply)
          : await textReplyToClient(ticket, doneText(ticket.number), "done");
    }
    if (text === "sent") {
      return { outcome: { status: "sent", failure: null, emailedAudiences: [] }, texted: true, byText };
    }
    if (text === "uncertain" && retry.automatic) {
      return { outcome: { status: "uncertain", failure: "text", emailedAudiences: [] }, texted: false, byText };
    }

    const outcome =
      content.kind === "reply"
        ? await emailClients(
            ticket,
            {
              kind: "reply",
              authorEmail: content.exclude,
              body: content.body,
              messageId: content.reply.messageId,
              retryable: true,
            },
            content.exclude,
            retry.emailedAudiences,
          )
        : await emailClients({ ...ticket, status: "done" }, { kind: "done" }, undefined, retry.emailedAudiences);
    if (outcome.status === "sent" || (text !== "failed" && text !== "uncertain")) {
      return { outcome, texted: false, byText };
    }
    return {
      outcome: {
        ...outcome,
        status: text === "uncertain" || outcome.status === "uncertain" ? "uncertain" : "failed",
        failure: outcome.failure ?? "text",
      },
      texted: false,
      byText,
    };
  }

  /** Save a delivery outcome, trying once more if the write fails. Never throws. */
  async function saveDelivery(write: () => Promise<unknown>) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await write();
        return;
      } catch (error) {
        logFailure(`delivery outcome record failed, attempt ${attempt}`)(error);
      }
    }
  }

  function finishDelivery(claim: Extract<DeliveryClaim, { status: "claimed" }>, outcome: DeliveryOutcome) {
    return saveDelivery(() =>
      store.finishDelivery({ ...outcome, deliveryId: claim.deliveryId, attempt: claim.attempt, at: nowIso() }),
    );
  }

  /**
   * Deliver Kyle's public reply: a text on a Text Ticket or one a client
   * texted into, otherwise an email to the client contacts (never its author).
   * `recordKyleReply` and `retryReplyDelivery` both deliver through here,
   * so anything delivery needs must come from the saved reply. Never
   * throws. Null for a Logged ticket, which is silent.
   */
  async function deliverKyleReply(
    ticket: DeskTicket,
    author: DeskAuthor,
    body: string,
    messageId: string,
    emailedAudiences: EmailAudience[] = [],
  ): Promise<DeliveryOutcome | null> {
    // A Logged ticket is silent: no reply text or email reaches the client.
    if (!messagesClient(ticket.channel)) return null;

    const { texted, byText, outcome } = await deliverToClient(
      ticket,
      { kind: "reply", body, exclude: author.email, reply: { messageId, authorId: author.id } },
      { emailedAudiences, automatic: false },
    );
    // Only once every email went out does the conversation show it went by email instead.
    if (byText && !texted && outcome.status === "sent") {
      await store
        .recordTicketReplyEmailFallback({
          ticketId: ticket.id,
          ticketMessageId: messageId,
          organizationId: ticket.organizationId,
          body,
          authorId: author.id,
          at: nowIso(),
        })
        .catch(logFailure("ticket reply email fallback record failed"));
    }
    return outcome;
  }

  /** Email a public message to the client contacts, never its author. */
  async function emailClientContacts(
    ticket: DeskTicket,
    author: DeskAuthor,
    body: string,
    messageId: string,
  ): Promise<void> {
    if (!messagesClient(ticket.channel)) return;
    await emailClients(
      ticket,
      { kind: "reply", authorEmail: author.email, body, messageId, retryable: false },
      author.email,
    );
  }

  /**
   * After a new Ticket (any Channel): triage it, then alert Kyle with the
   * result. Runs after the response; never throws.
   */
  async function announceNewTicket(
    ticket: DeskTicket,
    billingType: BillingType | null,
    attachmentNames: string[],
    alertText: string = newTicketAlertText(ticket),
  ) {
    const summary = await runTriage(ticket, billingType, attachmentNames);
    const triaged = summary
      ? { ...ticket, priority: summary.appliedPriority, category: summary.appliedCategory }
      : ticket;
    await Promise.all([
      // The first alert for a Ticket carries its triage flags; later ones don't.
      relayToKyle(ticket, alertText, null, relayTriageFlags(summary)),
      startNotionTask(triaged, summary?.summary ?? null),
    ]);
  }

  /**
   * The billing type to triage a Text Ticket with: its client's, found
   * through the number that last texted about it while that number is
   * still saved to the Ticket's client. Null on any doubt or failure.
   */
  async function textTicketBillingType(ticket: DeskTicket): Promise<BillingType | null> {
    try {
      const number = await store.findTextNumberForTicket(ticket.id);
      const contact = number ? await store.findContactByPhone(number) : null;
      return contact?.organizationId === ticket.organizationId ? contact.billingType : null;
    } catch {
      return null;
    }
  }

  /**
   * The rest of an assignment's or a convert's follow-up, as the holder of its claim:
   * triage (unless already triaged; what a resume needs from it is saved on
   * the follow-up before the Ticket is marked triaged), the Notion task (at
   * most one per Ticket), and the welcome text when the assignment saved
   * the number (once per number). The follow-up is marked done only when
   * triage ran (or is off) and nothing failed; otherwise it stays open for
   * a retry of the request or the daily sweep (`resumeUnfinishedFollowUps`)
   * once the claim's lease runs out, which skips whatever an earlier run
   * finished. Never throws.
   */
  async function finishFollowUp(
    ticket: DeskTicket,
    followUp: TicketFollowUp,
    billingType?: BillingType | null,
  ) {
    try {
      let triage: FollowUpTriage | null = followUp.triage;
      let triaged = ticket;
      let triageComplete = true;
      if (!ticket.aiTriagedAt) {
        const run = await triageTicket(
          ticket,
          billingType === undefined ? await textTicketBillingType(ticket) : billingType,
          [],
          (found) =>
            store.saveTicketFollowUpTriage(ticket.id, {
              summary: found.summary ?? null,
              flags: relayTriageFlags(found),
            }),
        );
        // A failed run (or a failed save) leaves the Ticket untriaged: the
        // follow-up stays open, so the next resume triages it again.
        triageComplete = run.complete;
        const summary = run.summary;
        if (summary) {
          triaged = { ...ticket, priority: summary.appliedPriority, category: summary.appliedCategory };
          triage = { summary: summary.summary ?? null, flags: relayTriageFlags(summary) };
        }
      }
      const notionOk = await startNotionTask(triaged, triage?.summary ?? null);
      let welcomeOk = true;
      if (followUp.welcomePhone) {
        try {
          const welcome = await desk.welcomeContactNumber(followUp.welcomePhone);
          // A gateway error or failed check is retried; disabled texting, an
          // opt-out or missing consent isn't.
          welcomeOk = !(welcome.status === "not_sent" && welcome.failed);
        } catch (error) {
          welcomeOk = false;
          logFailure("welcome text failed")(error);
        }
      }
      if (triageComplete && notionOk && welcomeOk) {
        await store.markTicketFollowUpDone(ticket.id);
      }
    } catch (error) {
      logFailure("ticket follow-up failed")(error);
    }
  }

  /**
   * A retry of the request that made a Ticket (an assignment or a convert), or the
   * daily sweep, found its follow-up unfinished: claim it if nobody holds
   * it, and return the rest to run after the response. Null when there is
   * nothing to resume (done, held, or no follow-up).
   */
  async function resumeFollowUp(ticketId: string): Promise<(() => Promise<void>) | null> {
    const followUp = await store.claimTicketFollowUp(ticketId);
    if (!followUp) return null;
    const ticket = await store.getTicket(ticketId);
    if (!ticket) return null;
    return () => finishFollowUp(ticket, followUp);
  }

  async function postReply(
    input: ReplyInput,
    visibility: TicketMessageVisibility,
    reopensTicket: boolean,
  ): Promise<ReplyResult> {
    const ticket = await store.getTicket(input.ticketId);
    if (!ticket) return { status: "not_found" };

    // Checked before anything commits: a reply is never saved with files
    // that were always going to be refused.
    const files = input.files ?? [];
    const attachmentError = validateAttachmentSelection(files);
    if (attachmentError) return { status: "invalid_attachments", error: attachmentError };

    // The message, last activity and any reopen commit together, with the
    // reopen decided from the Ticket's state at write time: a Done the
    // Notion sync committed after the read above still reopens.
    const posted = await store.postTicketReply({
      ticketId: ticket.id,
      authorId: input.author.id,
      visibility,
      channel: input.channel,
      body: input.body,
      externalMessageId: input.externalMessageId ?? null,
      at: nowIso(),
      reopens: reopensTicket,
    });
    if (!posted) return { status: "not_found" };
    const message = { id: posted.messageId };
    if (posted.duplicate) return { status: "duplicate", messageId: message.id };

    // The reply is committed: a failed upload must not skip the reopen's
    // Notion reset, Kyle's Relay alert or delivery. It is logged and
    // reported for the attachments alone.
    let attachmentsFailed = false;
    if (files.length > 0) {
      try {
        await store.attachFiles({
          ticketId: ticket.id,
          organizationId: ticket.organizationId,
          uploadedBy: input.author.id,
          visibility,
          files,
          messageId: message.id,
        });
      } catch (error) {
        attachmentsFailed = true;
        logFailure("reply attachments upload failed")(error);
      }
    }

    if (posted.reopened && posted.previousStatus === "done") {
      await reopenNotionTask(ticket.id);
    }

    if (visibility === "public") {
      if (reopensTicket) {
        await Promise.all([
          relayToKyle(ticket, input.body, message.id),
          emailClientContacts(ticket, input.author, input.body, message.id),
        ]);
      } else {
        const outcome = await deliverKyleReply(ticket, input.author, input.body, message.id);
        if (outcome) {
          await saveDelivery(() =>
            store.recordDelivery({
              ...outcome,
              ticketId: ticket.id,
              messageId: message.id,
              kind: "reply",
              doneAt: null,
              at: nowIso(),
            }),
          );
        }
      }
    }

    return { status: "posted", messageId: message.id, attachmentsFailed };
  }

  /**
   * Alert Kyle about a client's text: the client, the contact, an excerpt
   * and a link (the Ticket it joined, or the client's conversation for a
   * Pending text). Every client text alerts, whatever the Ticket's Channel,
   * or nobody would see it. Never throws.
   */
  async function alertKyleAboutText(
    contact: TextContact,
    body: string,
    joined: { ticket: DeskTicket; messageId: string } | null,
    conversationMessageId: string,
  ) {
    if (!config.kylePersonalPhone) {
      console.warn("[ticket-desk] KYLE_PERSONAL_PHONE unset; no alert for a client text");
      return;
    }
    const alertBody = formatClientTextAlert({
      organizationName: joined?.ticket.organizationName ?? contact.organizationName,
      contactName: contact.contactName,
      ticketNumber: joined?.ticket.number ?? null,
      text: body,
      url: joined
        ? adminTicketUrl(config.siteUrl, joined.ticket.id)
        : adminConversationUrl(config.siteUrl, contact.organizationId),
    });
    await sendRelayAlert(
      joined
        ? { ticketId: joined.ticket.id, messageId: joined.messageId, body: alertBody }
        : { ticketId: null, conversationMessageId, messageId: null, body: alertBody },
    );
  }

  /**
   * A saved client's text, written in one transaction
   * (`receiveClientTextIntake`): the claim, the conversation message, and
   * when it joins an Open or Waiting-on-client Ticket (never a Logged one), the Ticket message
   * and update. Where it goes is decided there, under the client's intake
   * lock, so two texts close together can't split between a Ticket and
   * pending. A retried webhook finds the claim and writes nothing. No
   * automated reply goes to the client; Kyle's alert follows the commit
   * and never throws. `rerouted` means the number left that client after
   * the lookup: nothing was written, route again.
   */
  async function receiveSavedClientText(
    input: ClientTextInput,
    contact: TextContact,
  ): Promise<ClientTextResult | "rerouted"> {
    const body = textBodyWithMedia(input.body, input.mediaCount);
    const received = await store.receiveClientTextIntake({
      claim: { providerMessageId: input.providerMessageId, fromNumber: contact.phoneE164, receivedAt: nowIso() },
      organizationId: contact.organizationId,
      toNumber: input.to ?? null,
      body,
    });
    if (received.status === "rerouted") return "rerouted";
    if (received.status === "duplicate") return { status: "duplicate" };

    if (received.status === "joined") {
      const joined = { ticket: received.ticket, messageId: received.messageId };
      await alertKyleAboutText(contact, body, joined, received.conversationMessageId);
      return { status: "joined", ...joined };
    }
    await alertKyleAboutText(contact, body, null, received.conversationMessageId);
    return {
      status: "pending",
      organizationId: contact.organizationId,
      conversationMessageId: received.conversationMessageId,
    };
  }

  /** Text Kyle an "[unknown]" Relay alert and log it. Never throws. */
  async function relayUnmatchedToKyle(unmatched: UnmatchedText) {
    if (!config.kylePersonalPhone) {
      console.warn("[ticket-desk] KYLE_PERSONAL_PHONE unset; no Relay alert for an Unmatched text");
      return;
    }
    await sendRelayAlert({
      ticketId: null,
      unmatchedTextId: unmatched.id,
      messageId: null,
      body: formatUnmatchedAlert(unmatched.fromNumber, adminUnmatchedTextsUrl(config.siteUrl)),
    });
  }

  /**
   * A text from a number not saved to any client: record it as a pending
   * Unmatched text (never a Ticket) and alert Kyle. Nothing is sent back.
   * The claim and the record commit together, so a retry records it once
   * and a failure leaves nothing for the retry to skip. `matched` means an
   * assignment saved the number after the caller's lookup: nothing was
   * written, and the caller routes the text as a client text.
   */
  async function receiveUnmatchedText(
    input: ClientTextInput,
  ): Promise<ClientTextResult | "matched"> {
    const recorded = await store.recordUnmatchedText({
      providerMessageId: input.providerMessageId,
      fromNumber: input.from,
      body: textBodyWithMedia(input.body, input.mediaCount),
      receivedAt: nowIso(),
    });
    if (recorded.status === "matched") return "matched";
    if (recorded.status === "duplicate") return { status: "duplicate" };
    await relayUnmatchedToKyle(recorded.unmatchedText);
    return { status: "unmatched", unmatchedText: recorded.unmatchedText };
  }

  /**
   * Route a client's (non-keyword) text by its sender: a saved number's
   * text joins an Open or Waiting non-Logged Ticket or becomes a Pending text; any
   * other becomes an Unmatched text. Each write
   * re-checks the number's owner under its lock, so if an admin saves,
   * removes or moves the number between the lookup and the write, nothing
   * is written and the text is routed again from a fresh lookup (to the
   * new client, or Unmatched). After a few such changes in a row, throw so
   * the provider retries later.
   */
  async function routeClientText(input: ClientTextInput): Promise<ClientTextResult> {
    for (let attempt = 0; attempt < MAX_ROUTING_ATTEMPTS; attempt += 1) {
      const contact = await store.findContactByPhone(input.from);
      if (!contact) {
        const unmatched = await receiveUnmatchedText(input);
        if (unmatched === "matched") continue;
        return unmatched;
      }

      const routed = await receiveSavedClientText(input, contact);
      if (routed !== "rerouted") return routed;
    }
    throw new Error("Client text: sender's number changed while routing");
  }

  function statusNote(from: TicketStatus, to: TicketStatus): string {
    return `Status changed from ${ticketStatusLabels[from]} to ${ticketStatusLabels[to]}.`;
  }

  /**
   * The single Done notice: a text for a Text Ticket (emailed when the text
   * can't be sent), otherwise an email to the client contacts. A Logged
   * ticket is silent. Its outcome is recorded, so the daily sweep can retry
   * one that definitely failed (`retryFailedDoneNotices`). Never throws.
   */
  async function notifyClientDone(ticket: DeskTicket, doneAt: string, messageId: string | null) {
    if (!messagesClient(ticket.channel)) return;
    const { outcome } = await deliverToClient(ticket, { kind: "done" });
    await saveDelivery(() =>
      store.recordDelivery({ ...outcome, ticketId: ticket.id, messageId, kind: "done", doneAt, at: nowIso() }),
    );
  }

  /**
   * The welcome text an assignment owes its number, after the response.
   * Sent once per number (`welcomeContactNumber` claims it), so running it
   * again after a lost response or a repeat sends nothing twice. The number
   * must still be saved to that client when it runs (Client setup may have
   * removed or moved it since). Never throws.
   */
  function welcomeAfterAssignment(phoneE164: string, organizationId: string) {
    return async () => {
      try {
        const contact = await store.findContactByPhone(phoneE164);
        if (contact?.organizationId !== organizationId) {
          console.info("[ticket-desk] welcome text skipped: the number is no longer saved to that client");
          return;
        }
        const welcome = await desk.welcomeContactNumber(phoneE164);
        if (welcome.status === "not_sent" && welcome.failed) {
          console.error("[ticket-desk] welcome text after an assignment failed; assign again to retry");
        }
      } catch (error) {
        logFailure("welcome text failed")(error);
      }
    };
  }

  /**
   * An Unmatched text that is no longer pending. If it was assigned, the
   * result carries what that assignment may still owe: the welcome text
   * (its request may have died after the commit), while the number is
   * still saved to that client; or, for an assignment from before the
   * Inbox that opened a Ticket, its unfinished follow-up.
   */
  async function resolvedAlready(
    unmatched: UnmatchedText,
  ): Promise<Extract<AssignUnmatchedTextResult, { status: "already_resolved" }>> {
    const outcome = unmatched.outcome as Exclude<UnmatchedTextOutcome, "pending">;
    let followUp: (() => Promise<void>) | null = null;
    if (outcome === "assigned" && unmatched.ticketId) {
      followUp = await resumeFollowUp(unmatched.ticketId);
    } else if (outcome === "assigned" && unmatched.organizationId) {
      const contact = await store.findContactByPhone(unmatched.fromNumber);
      if (contact?.organizationId === unmatched.organizationId) {
        followUp = welcomeAfterAssignment(unmatched.fromNumber, unmatched.organizationId);
      }
    }
    return followUp ? { status: "already_resolved", outcome, followUp } : { status: "already_resolved", outcome };
  }

  async function resolvedOutcome(id: string): Promise<Exclude<UnmatchedTextOutcome, "pending">> {
    const current = await store.getUnmatchedText(id);
    return current?.outcome === "ignored" ? "ignored" : "assigned";
  }

  const desk = {
    /** Look up a Ticket, e.g. so a route can check who may act on it. */
    getTicket(ticketId: string) {
      return store.getTicket(ticketId);
    },

    /**
     * A client opened a Ticket in the portal. Its attachments are checked
     * before anything commits; once the Ticket is saved, a failed upload is
     * reported for the files alone and never skips triage, Kyle's Relay
     * alert or the Notion task (a client retrying would duplicate it).
     */
    async createPortalTicket(input: PortalTicketInput): Promise<PortalTicketResult> {
      const files = input.files ?? [];
      const attachmentError = validateAttachmentSelection(files);
      if (attachmentError) return { status: "invalid_attachments", error: attachmentError };

      const createdAt = nowIso();
      const ticket = await store.createTicket({
        organizationId: input.organization.id,
        createdBy: input.author.id,
        type: "request",
        channel: "portal",
        // Clients describe what they need; triage (and Kyle) set the rest.
        priority: "normal",
        category: null,
        title: input.title,
        description: input.description,
        createdAt,
      });

      let attachmentsFailed = false;
      if (files.length > 0) {
        try {
          await store.attachFiles({
            ticketId: ticket.id,
            organizationId: ticket.organizationId,
            uploadedBy: input.author.id,
            visibility: "public",
            files,
          });
        } catch (error) {
          attachmentsFailed = true;
          logFailure("new ticket attachments upload failed")(error);
        }
      }

      const followUp = () =>
        announceNewTicket(
          ticket,
          input.organization.billingType,
          attachmentsFailed ? [] : files.map((file) => file.name),
        );

      return { status: "created", ticket, followUp, attachmentsFailed };
    },

    /**
     * A text from a saved client number to the Business number lands in the
     * client's text conversation (the Inbox). It joins the client's most
     * recently active Open or Waiting-on-client Ticket (Waiting goes back to
     * Open); otherwise it is a Pending text. A text never joins or reopens a
     * Done or Logged Ticket, and the client gets no automated reply. Kyle gets an
     * alert either way. A number not saved to any client becomes an
     * Unmatched text and Kyle gets an "[unknown]" alert.
     */
    async receiveClientText(input: ClientTextInput): Promise<ClientTextResult> {
      if (config.kylePersonalPhone && input.from === config.kylePersonalPhone) {
        return { status: "personal_number" };
      }
      const keyword = await keywordFor(input);
      if (keyword) return handleCarrierKeyword(input, keyword);
      return routeClientText(input);
    },

    /**
     * Kyle texted the Business number from his personal phone. Replies go
     * out from the admin, so nothing he texts there is relayed to anyone. A
     * carrier keyword (STOP, START, HELP, ...) is handled as from any
     * number. Anything else is claimed by its MessageSid in `inbound_texts`
     * and answered once with the Inbox link; a retried webhook finds the
     * claim and sends nothing. The answer goes out after the claim commits,
     * so a failed send is logged and never repeated.
     */
    async receiveKylePhoneText(input: KylePhoneTextInput): Promise<KylePhoneTextResult> {
      const from = config.kylePersonalPhone;
      if (!from) throw new Error("Kyle's phone text: KYLE_PERSONAL_PHONE is not set");
      const text: ClientTextInput = { ...input, from, mediaCount: 0 };
      const keyword = await keywordFor(text);
      if (keyword) {
        const handled = await handleCarrierKeyword(text, keyword);
        return handled.status === "carrier_keyword" ? handled : { status: "duplicate" };
      }
      const claimed = await store.claimKylePhoneText({
        providerMessageId: input.providerMessageId,
        fromNumber: from,
        receivedAt: nowIso(),
      });
      if (!claimed) return { status: "duplicate" };
      const answer = await sendText({ to: from, body: kylePhoneAutoAnswer(adminInboxUrl(config.siteUrl)) });
      return answer.status === "sent" ? { status: "auto_answered" } : { status: "auto_answer_not_sent" };
    },

    /**
     * Kyle logged a text a client sent to his personal phone. A Logged ticket
     * is silent: nothing about it ever reaches the client (GLOSSARY.md).
     */
    async createLoggedTicket(input: LoggedTicketInput): Promise<CreatedTicket> {
      const ticket = await store.createTicket({
        organizationId: input.organization.id,
        createdBy: null,
        type: "request",
        channel: "logged",
        priority: "normal",
        category: null,
        title: input.title,
        description: input.sharedText,
        createdAt: nowIso(),
      });

      const followUp = async () => {
        const summary = await runTriage(ticket, input.organization.billingType, []);
        await startNotionTask(ticket, summary?.summary ?? null);
        // No Relay alert: Kyle logged it himself.
      };

      return { ticket, followUp };
    },

    /**
     * Text a number from the Business number, unless it opted out. Use this
     * (never the gateway) for any new kind of desk text.
     */
    sendText,

    /**
     * Client setup saved a new contact number: send the welcome text, once
     * per number, and only with recorded SMS consent. A welcome that wasn't
     * sent (no consent, texting off, a failure) is not counted, so a later
     * save or Kyle's resend can send it.
     */
    async welcomeContactNumber(phoneE164: string): Promise<WelcomeTextResult> {
      const refusal = await welcomeRefusal(phoneE164);
      if (refusal) return refusal;
      const claimed = await store.claimWelcomeText(phoneE164, nowIso());
      if (!claimed) return { status: "already_sent" };

      const result = await sendText({ to: phoneE164, body: WELCOME_TEXT });
      if (result.status !== "sent") {
        await store
          .releaseWelcomeText(phoneE164)
          .catch(logFailure("welcome text release failed"));
      }
      return result;
    },

    /**
     * A client sent a Bank document through their Upload link: a Relay alert
     * naming the client, with a link to their Bank documents tab. Never
     * throws (see sendRelayAlert).
     */
    alertBankDocumentReceived(input: {
      bankDocumentId: string;
      organizationId: string;
      organizationName: string;
    }): Promise<RelayAlertOutcome> {
      return sendRelayAlert({
        ticketId: null,
        bankDocumentId: input.bankDocumentId,
        messageId: null,
        body: formatBankDocumentAlert(
          input.organizationName,
          adminBankDocumentsUrl(config.siteUrl, input.organizationId),
        ),
      });
    },

    /** Kyle resends the welcome text from the admin. Only numbers with recorded SMS consent get it. */
    async resendWelcomeText(phoneE164: string): Promise<ResendWelcomeTextResult> {
      const refusal = await welcomeRefusal(phoneE164);
      if (refusal) return refusal;
      const result = await sendText({ to: phoneE164, body: WELCOME_TEXT });
      if (result.status === "sent") {
        await store
          .claimWelcomeText(phoneE164, nowIso())
          .catch(logFailure("welcome text record failed"));
      }
      return result;
    },

    /** A client replied, on the portal or by email. Reopens Waiting or Done Tickets. */
    recordClientReply(input: ReplyInput): Promise<ReplyResult> {
      return postReply(input, "public", true);
    },

    /**
     * An inbound email reply, or some of its files, wasn't saved: one Relay
     * alert per email. Returns false when it failed and may be retried.
     */
    async alertUnsavedEmailReply(input: { ticket: DeskTicket; emailId: string; text: string; detail: string }) {
      const { ticket, emailId } = input;
      if (!sendsRelayAlert(ticket.channel) || !config.kylePersonalPhone) return true;
      if (!(await store.claimInboundEmailAlert(emailId, ticket.id, nowIso()))) return true;
      const outcome = await relayToKyle(ticket, input.text, null, [input.detail]);
      if (outcome !== "failed") return true;
      await store.releaseInboundEmailAlert(emailId).catch(logFailure("inbound email alert release failed"));
      return false;
    },

    /**
     * Kyle assigned an Unmatched text to a client: the number is saved to a
     * contact (so the next text matches automatically) and every held text
     * from it moves into the client's conversation as a Pending text. No
     * Ticket, triage or Notion task until Kyle converts, and no alert: Kyle
     * acted himself. A newly saved number with recorded SMS consent gets
     * the welcome text after the response.
     */
    async assignUnmatchedText(input: AssignUnmatchedTextInput): Promise<AssignUnmatchedTextResult> {
      const unmatched = await store.getUnmatchedText(input.unmatchedTextId);
      if (!unmatched) return { status: "not_found" };
      if (unmatched.outcome !== "pending") return resolvedAlready(unmatched);

      // One transaction: the number, the moved texts and their links.
      const assigned = await store.assignUnmatchedTexts({
        unmatchedTextId: unmatched.id,
        organizationId: input.organization.id,
        contactName: input.contactName,
        at: nowIso(),
      });
      if (assigned.status === "already_resolved") {
        // Assigned by someone else a moment ago: resume what it owes.
        const current = await store.getUnmatchedText(unmatched.id);
        return current && current.outcome !== "pending" ? resolvedAlready(current) : assigned;
      }
      if (assigned.status !== "assigned") return assigned;

      return {
        status: "assigned",
        organizationId: input.organization.id,
        moved: assigned.moved,
        followUp: assigned.savedContact
          ? welcomeAfterAssignment(unmatched.fromNumber, input.organization.id)
          : async () => {},
      };
    },

    /** Kyle ignored an Unmatched text (admin list or IGNORE reply). Nothing else happens. */
    async ignoreUnmatchedText(unmatchedTextId: string): Promise<IgnoreUnmatchedTextResult> {
      const unmatched = await store.getUnmatchedText(unmatchedTextId);
      if (!unmatched) return { status: "not_found" };
      if (unmatched.outcome !== "pending") {
        return { status: "already_resolved", outcome: unmatched.outcome };
      }
      const ignored = await store.updateUnmatchedText(
        unmatchedTextId,
        { outcome: "ignored", resolvedAt: nowIso() },
        { expectedOutcome: "pending" },
      );
      if (!ignored) {
        return { status: "already_resolved", outcome: await resolvedOutcome(unmatchedTextId) };
      }
      return { status: "ignored" };
    },

    /**
     * Kyle's quick reply in a client's text conversation (the Inbox): an SMS
     * from the Business number to the number that last texted, with no
     * Ticket. It must still be saved to the client with texting on and not
     * opted out; there is no email fallback, so anything else is `not_sent`
     * with its reason. A sent reply is saved with its MessageSid and marks
     * the client's Pending texts up to the newest one shown answered. A repeated `requestId` (a
     * double-submit) sends nothing new.
     */
    async replyInConversation(input: ConversationReplyInput): Promise<ConversationReplyResult> {
      const at = nowIso();
      const claim = await store.startConversationReply({
        organizationId: input.organizationId,
        requestId: input.requestId,
        body: input.body,
        authorId: input.author.id,
        expectedTo: input.expectedTo ?? null,
        seen: input.seen ?? null,
        fromNumber: config.businessNumber,
        at,
      });
      switch (claim.status) {
        case "duplicate":
          return repeatedClaim(claim);
        case "conflict":
        case "stale_view":
          return { status: claim.status };
        case "number_changed":
          return { status: "number_changed", to: claim.to };
        case "no_number":
        case "opted_out":
        case "texting_off":
          return { status: "not_sent", reason: claim.status };
        case "claimed":
          break;
      }

      const result = await sendClaimedText({ ...claim, body: input.body }, input.organizationId, "quick reply");
      // Only a Try again's re-check finds its original no longer failed.
      return result.status === "not_retryable" ? { status: "not_sent", reason: "failed" } : result;
    },

    /**
     * Try again on an outbound text Twilio reported failed or undelivered:
     * sent as a new outbound text (same body, same number, same Ticket if
     * any), and the failed one stays as it was. Each failed text is retried
     * once (a double-submit gets `duplicate`); a retry that fails can be
     * retried in turn. Like a quick reply, there is no email fallback.
     */
    async retryText(input: TextRetryInput): Promise<TextRetryResult> {
      const claim = await store.startTextRetry({
        organizationId: input.organizationId,
        conversationMessageId: input.conversationMessageId,
        authorId: input.author.id,
        fromNumber: config.businessNumber,
        at: nowIso(),
      });
      switch (claim.status) {
        case "duplicate":
          return repeatedClaim(claim);
        case "not_found":
          return { status: "not_found" };
        case "not_failed":
          return { status: "not_retryable" };
        case "no_number":
        case "opted_out":
        case "texting_off":
          return { status: "not_sent", reason: claim.status };
        case "claimed":
          return sendClaimedText(claim, input.organizationId, "retried text");
      }
    },

    /**
     * A Twilio status callback for an outbound text, applied forward only
     * by MessageSid (see `textDeliveryAdvances`). Unknown SIDs and
     * statuses are ignored; a late or repeated callback writes nothing.
     */
    async recordTextDelivery(input: TextDeliveryInput): Promise<TextDeliveryResult> {
      const status = parseTextDeliveryStatus(input.status);
      const providerMessageId = input.providerMessageId.trim();
      if (!status || !providerMessageId) return { status: "ignored" };
      const outcome = await store.applyTextDeliveryStatus({
        providerMessageId,
        status,
        errorCode: status === "failed" || status === "undelivered" ? textDeliveryErrorCode(input.errorCode) : null,
        at: nowIso(),
      });
      return { status: outcome };
    },

    /** No reply needed: archive a client's pending group silently. Safe to repeat. */
    async dismissPendingTexts(input: {
      organizationId: string;
      pendingGroupId: string;
      /** The client texts the page showed. Missing or null is refused (`stale_view`). */
      seen?: SeenTexts | null;
    }): Promise<DismissPendingTextsResult> {
      return { status: await store.archivePendingGroup({ ...input, seen: input.seen ?? null }) };
    },

    /**
     * Convert to Ticket: a client's pending group (pending, answered or
     * archived texts in no Ticket) opens a Text Ticket with no author, in
     * one transaction. Its triage and Notion task run after the response
     * through the Ticket's follow-up, so a failure is resumed by converting
     * again or by the daily sweep. The client gets no message and Kyle no
     * alert (he is already there). A double-submit converts once.
     */
    async convertPendingTexts(input: ConvertPendingTextsInput): Promise<ConvertPendingTextsResult> {
      const group = await store.listPendingGroupTexts(input);
      if (group.length === 0) return { status: "not_found" };
      const first = group.find((text) => text.ticketId === null) ?? group[0];
      const title = input.title?.trim() || textTicketTitle(first.body);

      const converted = await store.convertPendingGroup({
        organizationId: input.organizationId,
        pendingGroupId: input.pendingGroupId,
        title,
        seen: input.seen ?? null,
        at: nowIso(),
      });
      if (converted.status === "not_found" || converted.status === "stale_view") return converted;
      if (converted.status === "already_in_ticket") {
        // The texts are in a Ticket either way: a failed resume is left for
        // the daily sweep, never turned into an error.
        const followUp = await resumeFollowUp(converted.ticketId).catch((error: unknown) => {
          logFailure("follow-up resume for an already converted group failed; left for the sweep")(error);
          return null;
        });
        return followUp
          ? { status: "already_in_ticket", ticketId: converted.ticketId, followUp }
          : { status: "already_in_ticket", ticketId: converted.ticketId };
      }
      // The convert returns its new Ticket: no read after the commit. Its
      // follow-up is claimed here; if the claim fails or this request dies
      // before finishing it, converting again or the daily sweep resumes it.
      // The Ticket exists either way, so the result says so.
      const { ticket } = converted;
      const followUp = await store
        .claimTicketFollowUp(ticket.id)
        .catch((error: unknown) => {
          logFailure(`follow-up claim for converted ticket #${ticket.number} failed; left for the sweep`)(error);
          return null;
        });
      return {
        status: "converted",
        ticket,
        followUp: followUp ? () => finishFollowUp(ticket, followUp) : async () => {},
      };
    },

    /**
     * Add to Ticket: a client's pending group joins one of that client's
     * Tickets, in one transaction. A Waiting-on-client or Done Ticket
     * reopens to Open, and a Done one's Notion task is set back to To do,
     * as a client message does. No alert or client message. Safe to repeat.
     */
    async attachPendingTexts(input: AttachPendingTextsInput): Promise<AttachPendingTextsResult> {
      const attached = await store.attachPendingGroup({ ...input, seen: input.seen ?? null, at: nowIso() });
      if (attached.status !== "attached") return attached;
      if (attached.previousStatus === "done") await reopenNotionTask(attached.ticket.id);
      return {
        status: "attached",
        ticketId: attached.ticket.id,
        reopened: attached.previousStatus !== "open",
      };
    },

    /** Kyle replied (admin screen), publicly or as an internal note. */
    recordKyleReply(input: KyleReplyInput): Promise<ReplyResult> {
      return postReply(input, input.visibility, false);
    },

    /**
     * Try again on one of Kyle's replies that didn't reach the client: the
     * same delivery, with every guard checked again, skipping audiences
     * already emailed. Claimed first, so a double-click sends once.
     */
    async retryReplyDelivery(input: ReplyDeliveryRetryInput): Promise<ReplyDeliveryRetryResult> {
      const ticket = await store.getTicket(input.ticketId);
      if (!ticket) return { status: "not_found" };
      if (!messagesClient(ticket.channel)) return { status: "not_retryable" };
      const claim = await store.claimDelivery({ ticketId: ticket.id, messageId: input.messageId, at: nowIso() });
      if (claim.status !== "claimed") return { status: claim.status };

      const outcome = (await deliverKyleReply(
        ticket,
        input.author,
        claim.body ?? "",
        input.messageId,
        claim.emailedAudiences,
      )) ?? { status: "cancelled" as const, failure: null, emailedAudiences: claim.emailedAudiences };
      await finishDelivery(claim, outcome);
      switch (outcome.status) {
        case "sent":
        case "no_recipients":
          return { status: outcome.status };
        case "cancelled":
          return { status: "not_retryable" };
        default:
          return { status: "failed" };
      }
    },

    /** Kyle set the Ticket state. Only Done tells the client, once. */
    async setTicketState(input: SetTicketStateInput): Promise<SetTicketStateResult> {
      const ticket = await store.getTicket(input.ticketId);
      if (!ticket) return { status: "not_found" };
      if (input.expectedRevision !== undefined && ticket.revision !== input.expectedRevision) {
        return { status: "conflict" };
      }

      const now = nowIso();
      const plan = planTicketStatusChange(ticket.status, input.status, now);
      if (plan.kind === "invalid") return { status: "invalid" };
      if (plan.kind === "unchanged") return { status: "unchanged" };

      const applied = await store.updateTicket(
        ticket.id,
        {
          status: plan.update.status,
          doneAt: plan.update.done_at,
          lastActivityAt: plan.update.last_activity_at,
        },
        { expectedStatus: ticket.status, expectedRevision: ticket.revision },
      );
      if (!applied) return { status: "conflict" };

      const next = plan.update.status;
      const note = await store
        .addMessage({
          ticketId: ticket.id,
          organizationId: ticket.organizationId,
          authorId: input.actorId,
          visibility: "public",
          channel: ticket.channel,
          isSystem: true,
          body: statusNote(ticket.status, next),
          createdAt: now,
        })
        .catch((error: unknown) => {
          logFailure("status note insert failed")(error);
          return null;
        });

      if (plan.notifyClientDone) {
        await notifyClientDone(ticket, plan.update.done_at ?? now, note?.message.id ?? null);
      }

      return { status: "changed", from: ticket.status, to: next };
    },

    /**
     * The daily sweep's cleanup: forget Twilio statuses staged for a
     * MessageSid no text got within 7 days (its save failed, or it was
     * never ours). Never throws.
     */
    async sweepStagedTextDeliveries(): Promise<{ removed: number }> {
      try {
        const cutoff = new Date(clock.now().getTime() - STAGED_TEXT_DELIVERY_TTL_MS).toISOString();
        return { removed: await store.deleteStagedTextDeliveriesBefore(cutoff) };
      } catch (error) {
        logFailure("staged delivery status sweep failed")(error);
        return { removed: 0 };
      }
    },

    /**
     * The daily sweep: finish follow-ups (assignments and converts) made in the last 7
     * days that are not done and that nobody holds (their request died, or
     * triage, the Notion task or the welcome text failed). With a `deadline` (epoch ms, by the
     * desk's clock) it starts no follow-up after it; the rest wait for the
     * next run. Never throws.
     */
    async resumeUnfinishedFollowUps(
      options: { deadline?: number } = {},
    ): Promise<{ resumed: number; errors: number }> {
      const result = { resumed: 0, errors: 0 };
      let ticketIds: string[];
      try {
        ticketIds = await store.listUnfinishedTicketFollowUps(7);
      } catch (error) {
        logFailure("follow-up sweep failed")(error);
        return { resumed: 0, errors: 1 };
      }
      for (const [index, ticketId] of ticketIds.entries()) {
        if (options.deadline !== undefined && clock.now().getTime() >= options.deadline) {
          console.warn(
            `[ticket-desk] follow-up sweep reached its time limit; ${ticketIds.length - index} left for the next run`,
          );
          break;
        }
        try {
          const finish = await resumeFollowUp(ticketId);
          if (!finish) continue;
          await finish();
          result.resumed += 1;
        } catch (error) {
          result.errors += 1;
          logFailure("follow-up resume failed")(error);
        }
      }
      return result;
    },

    /**
     * The daily sweep: retry Done notices that definitely failed, at most
     * three times each within 7 days, and only while the Ticket is still in
     * that same Done. One that may have gone out is never retried, and a
     * retry whose request died is never taken over. With a `deadline`
     * (epoch ms) it starts nothing after it. Never throws.
     */
    async retryFailedDoneNotices(
      options: { deadline?: number } = {},
    ): Promise<{ retried: number; errors: number }> {
      const result = { retried: 0, errors: 0 };
      let due: Array<{ deliveryId: string; ticketId: string }>;
      try {
        const now = clock.now().getTime();
        due = await store.listFailedDoneNotices({
          createdAfter: new Date(now - DONE_NOTICE_RETRY_WINDOW_MS).toISOString(),
          updatedBefore: new Date(now - DONE_NOTICE_RETRY_DELAY_MS).toISOString(),
          maxAttempts: MAX_DONE_NOTICE_ATTEMPTS,
          limit: MAX_DONE_NOTICES_PER_SWEEP,
        });
      } catch (error) {
        logFailure("Done notice sweep failed")(error);
        return { retried: 0, errors: 1 };
      }
      for (const { deliveryId, ticketId } of due) {
        if (options.deadline !== undefined && clock.now().getTime() >= options.deadline) {
          console.warn("[ticket-desk] Done notice sweep reached its time limit; the rest wait for the next run");
          break;
        }
        try {
          // Read before claiming: a failed read then leaves the notice for the next run.
          const ticket = await store.getTicket(ticketId);
          if (!ticket) continue;
          const claim = await store.claimDelivery({
            ticketId,
            deliveryId,
            maxAttempts: MAX_DONE_NOTICE_ATTEMPTS,
            at: nowIso(),
          });
          if (claim.status !== "claimed") continue;
          const stillDone =
            ticket.status === "done" &&
            ticket.doneAt !== null &&
            claim.doneAt !== null &&
            Date.parse(ticket.doneAt) === Date.parse(claim.doneAt);
          const { outcome } = stillDone
            ? await deliverToClient(
                ticket,
                { kind: "done" },
                { emailedAudiences: claim.emailedAudiences, automatic: true },
              )
            : { outcome: { status: "cancelled" as const, failure: null, emailedAudiences: claim.emailedAudiences } };
          await finishDelivery(claim, outcome);
          if (outcome.status !== "cancelled") result.retried += 1;
        } catch (error) {
          result.errors += 1;
          logFailure("Done notice retry failed")(error);
        }
      }
      return result;
    },

    /**
     * Bring Notion's task Status back to the desk (ADR-0001), run on a
     * schedule. A task newly Done in Notion sets its Ticket to Done, which
     * sends the single Done notice. Nothing else syncs from Notion.
     *
     * A task with a reset pending (a client reopened its Done Ticket and
     * the task isn't back to To do yet), or last seen Done on a Ticket
     * that is no longer Done, is never read as a fresh Done: the reset is
     * done here instead, so a stale Done never sends a second notice.
     */
    async syncNotionTasks(): Promise<NotionSyncResult> {
      const result: NotionSyncResult = { checked: 0, done: 0, reopened: 0, errors: 0 };
      let tasks;
      try {
        tasks = await store.listNotionTasksForUnfinishedTickets();
      } catch (error) {
        logNotionFailure("sync load")(error);
        return { ...result, errors: 1 };
      }

      for (const task of tasks) {
        result.checked += 1;
        try {
          const remoteStatus = await notion.getTaskStatus(task.taskId);
          const notionDone = remoteStatus === "Done";

          if (task.resetPending !== null || task.status === "Done") {
            // Only as the holder of the revision read (see resetNotionTask).
            // Any status but exactly To do (Done, Doing, ...) is set back.
            if (await resetNotionTask(task, remoteStatus === "To do")) result.reopened += 1;
            continue;
          }

          if (!notionDone) continue;
          // Fenced on the revision read with the task: a Ticket that changed
          // since (reopened by a client message, say) is left alone, and the
          // next run sees its current state.
          const ticket = await store.getTicket(task.ticketId);
          if (!ticket || ticket.revision !== task.ticketRevision || ticket.status === "done") {
            continue;
          }
          // The Done, its note and the task's Done marker commit together, so
          // a client reply after this point reopens the Ticket and resets the
          // marker, and nothing later in this run can overwrite that.
          const doneAt = nowIso();
          const completed = await store.completeTicketFromNotion({
            ticketId: ticket.id,
            expectedRevision: task.ticketRevision,
            at: doneAt,
            note: statusNote(ticket.status, "done"),
          });
          if (!completed) continue;
          result.done += 1;
          await notifyClientDone(ticket, doneAt, null);
        } catch (error) {
          result.errors += 1;
          logNotionFailure("sync")(error);
        }
      }
      return result;
    },
  };

  return desk;
}
