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
  DeskEmail,
  DeskPorts,
  DeskTicket,
  OutboundSms,
  SmsGateway,
  TextContact,
  ClaimSendState,
  ClientTextConfirmation,
  ConversationTextConfirmation,
  FollowUpTriage,
  NewTicketTriageContext,
  NotionTaskCreateClaim,
  RelayAlertDraft,
  RelayDelivery,
  RelayDeliveryOutcome,
  RelayFallbackChannel,
  TicketFollowUp,
  TicketStore,
  TriageEmailSummary,
  TriageOutcome,
  TriageRequest,
  UnmatchedText,
  UnmatchedTextOutcome,
} from "@/lib/ticketDesk/ports";
import {
  adminConversationUrl,
  adminInboxUrl,
  adminTicketUrl,
  adminUnmatchedTextsUrl,
  carrierKeyword,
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
  relayFallbackContent,
  type RelayAlertKind,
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

/**
 * The priority every Ticket opens with, here and in
 * `desk_convert_pending_texts`. Clients choose neither priority nor
 * category, so any other value before triage was set by Kyle.
 */
const NEW_TICKET_PRIORITY = "normal";
/**
 * How long the desk waits for triage before treating it as failed, so the
 * Relay alert and the Notion task still fit in a 60-second request.
 */
export const TRIAGE_TIMEOUT_MS = 20_000;
/** How many times triage's result is decided again when Kyle edits the Ticket just before the write. */
const MAX_TRIAGE_SAVE_ATTEMPTS = 3;

/** Resets one claim holder runs when client reopens keep asking for another. */
const MAX_NOTION_RESET_ROUNDS = 3;
/**
 * A Notion task create claimed this long ago with no task linked belongs to
 * a request that died (longer than any request runs): its outcome is
 * unknown, so Kyle is told instead of creating a second task. The same
 * lease as follow-up and reset claims.
 */
const NOTION_CREATE_LEASE_MS = 10 * 60 * 1000;
/** Attempts at one Relay alert, the first included, before it is given up. */
export const RELAY_DELIVERY_MAX_ATTEMPTS = 5;
/** How long a failed Relay alert is retried, as long as a follow-up is. */
const RELAY_DELIVERY_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
/** Failed Relay alerts one sweep takes on. */
const RELAY_DELIVERY_SWEEP_LIMIT = 50;
/** How long a status no text got yet is kept: a SID is saved within seconds, or never. */
const STAGED_TEXT_DELIVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/*
 * Every text a client can get from the Business number. Each names the
 * brand, because carriers check the campaign's sample messages against
 * what is sent. Kyle's own replies on a Text Ticket are sent as he wrote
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

type RelayDeliveryResult =
  | { outcome: "sent"; via: "text" | RelayFallbackChannel }
  | { outcome: "failed" | "uncertain" };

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

export type WelcomeTextResult = SendTextResult | { status: "already_sent" };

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
}

export type ClientTextResult =
  /** No Open or Waiting-on-client Ticket: a Pending text in the client's conversation. */
  | { status: "pending"; organizationId: string; conversationMessageId: string }
  /** It joined the client's Open or Waiting-on-client Ticket. */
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
  "in_flight" | "unknown" | "conflict" | "number_changed",
  string
> = {
  in_flight: "Still sending this text. Refresh in a moment to see how it went.",
  unknown:
    "Status unknown: I can't tell whether this text went out. Refresh to check the conversation before sending it again.",
  conflict: "Not sent: this draft was already used for a different text. Refresh the page and send it again.",
  number_changed: "Not sent: a new text arrived from another number. Refresh, check the number and send again.",
};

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
  | { status: "not_found" };

export interface ConvertPendingTextsInput {
  organizationId: string;
  pendingGroupId: string;
  /** Kyle's edited title; blank or null uses the first text's first line. */
  title: string | null;
  /** Kyle, who converted it (not the Ticket's author: a Text Ticket has none). */
  actor: DeskAuthor;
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
  | { status: "not_found" };

export interface AttachPendingTextsInput {
  organizationId: string;
  pendingGroupId: string;
  /** The client's Ticket to add the texts to. */
  ticketId: string;
}

export type AttachPendingTextsResult =
  | { status: "attached"; ticketId: string; reopened: boolean }
  /** Nothing left to add: the group is in a Ticket already. */
  | { status: "already_in_ticket"; ticketId: string }
  | { status: "not_found" }
  /** No such Ticket, or it is another client's. */
  | { status: "ticket_not_found" };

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
          : { consent: keyword === "start", keyword: input.body.trim().toUpperCase() },
    });
    return recorded ? { status: "carrier_keyword", keyword } : { status: "duplicate" };
  }

  /**
   * Email the client contacts, one email per audience: portal members may
   * reply by email; direct contacts (no portal account) are told to text
   * or email Kyle instead, since inbound email would refuse their reply.
   * `exclude` (a reply's author) never gets a copy, whatever its case.
   * Failures are logged, never thrown. Returns false only when there was
   * someone to email and every email failed (a follow-up retries those).
   * `onSent` runs when at least one email went out.
   */
  async function emailClients(
    ticket: DeskTicket,
    email: { kind: "reply"; authorEmail: string; body: string } | { kind: "done" },
    exclude?: string,
    onSent?: () => Promise<void>,
  ): Promise<boolean> {
    let recipients;
    try {
      recipients = await store.listClientEmails(ticket.organizationId);
    } catch (error) {
      logFailure(`${email.kind} email recipients lookup failed`)(error);
      return false;
    }
    const excluded = exclude?.trim().toLowerCase();
    const keep = (list: string[]) =>
      list.filter((address) => address.trim().toLowerCase() !== excluded);
    const audiences: Array<[DeskEmail["audience"], string[]]> = [
      ["portal", keep(recipients.portalMembers)],
      ["direct", keep(recipients.directContacts)],
    ];
    let attempted = 0;
    let failed = 0;
    for (const [audience, to] of audiences) {
      if (to.length === 0) continue;
      attempted += 1;
      try {
        await mailer.send(
          email.kind === "reply"
            ? { ...email, to, audience, ticket }
            : { kind: "done", to, audience, ticket },
        );
      } catch (error) {
        failed += 1;
        logFailure(`${email.kind} email failed`)(error);
      }
    }
    if (onSent && failed < attempted) await onSent();
    return attempted === 0 || failed < attempted;
  }

  /**
   * One analysis, bounded by `TRIAGE_TIMEOUT_MS`: a model that hasn't
   * answered by then is aborted and counts as `"failed"`, and a later
   * answer is ignored.
   */
  async function analyzeWithinTimeout(request: TriageRequest): Promise<TriageOutcome> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<TriageOutcome>((resolve) => {
      timer = setTimeout(() => {
        console.error(`[ticket-desk] triage of #${request.ticket.number} timed out`);
        resolve("failed");
        controller.abort();
      }, TRIAGE_TIMEOUT_MS);
    });
    try {
      return await Promise.race([triage.analyze(request, controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run triage on a new Ticket and record it: priority and category on the
   * Ticket, the full analysis as an internal note. `complete` is false
   * when it failed (the provider failed, threw or timed out, or saving it
   * did) and the Ticket wasn't marked triaged: a follow-up then stays open
   * and runs it again. Triage that is switched off is complete. Never
   * throws: triage must never block a Ticket.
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
    /** Reads what to analyze in place of the Ticket's description; a failed read fails triage. */
    readDescription?: () => Promise<string | undefined>,
  ): Promise<{ summary: TriageEmailSummary | null; complete: boolean }> {
    try {
      const description = readDescription ? await readDescription() : undefined;
      const analysis = await analyzeWithinTimeout({
        ticket,
        ...(description === undefined ? {} : { description }),
        billingType,
        attachmentNames,
      });
      if (analysis === "failed") return { summary: null, complete: false };
      if (!analysis) return { summary: null, complete: true };
      const result = analysis.triage;

      // Kyle may have set either field since the Ticket opened, even before
      // a resume read it, so both are read again now. The write applies only
      // if they still hold what was read; otherwise they are decided again.
      let summary: TriageEmailSummary | null = null;
      for (let attempt = 0; !summary && attempt < MAX_TRIAGE_SAVE_ATTEMPTS; attempt += 1) {
        const current = await store.getTicket(ticket.id);
        if (!current) break;

        const priorityUntouched =
          ticket.priority === NEW_TICKET_PRIORITY && current.priority === NEW_TICKET_PRIORITY;
        const candidate: TriageEmailSummary = {
          summary: result.summary,
          appliedPriority: priorityUntouched
            ? resolveTriagedPriority(current.priority, result.suggested_priority)
            : current.priority,
          appliedCategory:
            ticket.category === null
              ? resolveTriagedCategory(current.category, result.suggested_category)
              : current.category,
          missingInfo: result.missing_info,
          clarifyingQuestions: result.clarifying_questions,
          workScope: result.work_scope,
          billingAssessment: assessBillability(billingType, result.work_scope),
          likelyOutOfScope: analysis.hasScope ? result.likely_out_of_scope : null,
        };
        if (persist) await persist(candidate);

        const saved = await store.updateTicket(
          ticket.id,
          {
            ...(candidate.appliedPriority === current.priority ? {} : { priority: candidate.appliedPriority }),
            ...(candidate.appliedCategory === current.category ? {} : { category: candidate.appliedCategory }),
            aiTriagedAt: nowIso(),
          },
          { expectedTriageFields: { priority: current.priority, category: current.category } },
        );
        if (saved) summary = candidate;
      }
      // The note and alert must not claim a priority that was never saved.
      if (!summary) return { summary: null, complete: false };
      const { appliedPriority, appliedCategory } = summary;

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
   * Kyle's reply (or the Done notice) on a Text Ticket goes to the client as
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
   * send) returns false, so the caller emails instead, never skips.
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
  ): Promise<boolean> {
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
      return false;
    }
    if (authorization.status !== "authorized") {
      console.info(
        `[ticket-desk] text on ticket #${ticket.number} not authorized (${authorization.status}); emailing`,
      );
      return false;
    }
    let confirmation: ClientTextConfirmation;
    try {
      confirmation = await store.confirmClientText({
        outboundId: authorization.outboundId,
        organizationId: ticket.organizationId,
      });
    } catch (error) {
      logFailure(`text re-check failed for ticket #${ticket.number}; emailing`)(error);
      return false;
    }
    if (confirmation.status !== "confirmed") {
      console.info(
        `[ticket-desk] text on ticket #${ticket.number} stopped at the re-check (${confirmation.status}); emailing`,
      );
      return false;
    }
    let providerMessageId: string | null = null;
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
      return false;
    }
    return true;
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
   * task or that notice is still owed (a follow-up then stays open); true when it exists,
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
      // Read before claiming: a failed read must not leave a claim behind.
      const clientPageId = await store.getOrganizationNotionClient(ticket.organizationId);
      const claim = await store.startNotionTaskCreate(ticket.id, nowIso());
      if (claim.status === "attempted") return settleEarlierNotionCreate(ticket, claim);
      let created: { taskId: string } | null;
      try {
        created = await notion.createTask({ ticket, triageSummary, clientPageId });
      } catch (error) {
        if (providerOutcomeUncertain(error)) {
          logNotionFailure("task create (outcome unknown)")(error);
          return await tellKyleNotionCreateUncertain(ticket);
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
    return tellKyleNotionCreateUncertain(ticket);
  }

  /**
   * Tell Kyle to check Notion, and mark the claim only after that. Returns
   * false, leaving the claim unmarked, when the notice didn't go out, so a
   * later run sends it. A notice that may have gone out settles the claim
   * like a sent one.
   */
  async function tellKyleNotionCreateUncertain(ticket: DeskTicket): Promise<boolean> {
    if ((await noticeToKyle(ticket, notionTaskUncertainNotice(ticket.number))) === "failed") return false;
    await store.markNotionTaskCreateUncertain(ticket.id, nowIso());
    return true;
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
   * Alert Kyle about a Ticket event (ADR-0002). Never for Logged tickets,
   * except a Business-number text that joins one: nobody else would see
   * it. Failures are logged; they never undo the event. Returns what
   * happened to the alert (see `sendRelayAlert`); `not_due` when none was
   * owed. A new Ticket's alert (no `messageId`) is retried by its
   * follow-up alone; a client message's by `retryFailedRelayAlerts`.
   */
  async function relayToKyle(
    ticket: DeskTicket,
    text: string,
    messageId: string | null,
    flags: string[] = [],
    incomingChannel?: TicketChannel,
  ): Promise<RelayAlertOutcome> {
    if (incomingChannel !== "text" && !sendsRelayAlert(ticket.channel)) return "not_due";
    const alert = { ticketId: ticket.id, messageId, body: formatRelayAlert(ticket, text, flags, config.siteUrl) };
    return messageId === null ? (await sendRelayAlert(alert)).outcome : deliverRelayAlert(alert);
  }

  /**
   * Get one alert to Kyle: a text to his phone, or else the first fallback
   * channel that takes it. Returns:
   * - `sent`: Twilio or a fallback channel took it;
   * - `failed`: nothing went out on any channel (none configured, the
   *   gateway disabled, Kyle's phone unset or opted out, a refusal); it is
   *   worth retrying;
   * - `uncertain`: it may have gone out (a timeout), so it is never sent
   *   again, on any channel.
   * Never throws.
   */
  async function sendRelayAlert(alert: RelayAlertDraft): Promise<RelayDeliveryResult> {
    const texted = await textRelayAlert(alert);
    if (texted !== "failed") return texted === "sent" ? { outcome: "sent", via: "text" } : { outcome: texted };
    const lines = alert.body.split("\n");
    const url = lines.pop() ?? adminInboxUrl(config.siteUrl);
    const [kind, subjectId]: [RelayAlertKind, string | null] = alert.unmatchedTextId
      ? ["unmatched_text", alert.unmatchedTextId]
      : alert.conversationMessageId
        ? ["pending_text", alert.conversationMessageId]
        : alert.bankDocumentId
          ? ["bank_document", alert.bankDocumentId]
          : alert.messageId
            ? ["client_message", alert.messageId]
            : ["new_ticket", alert.ticketId];
    return fallbackToKyle(kind, `relay-${kind}-${subjectId}`, lines, url);
  }

  /** Try Kyle's fallback channels in order. Never throws. */
  async function fallbackToKyle(
    kind: RelayAlertKind,
    key: string,
    lines: string[],
    url: string,
  ): Promise<RelayDeliveryResult> {
    const fallback = ports.relayFallback;
    for (const channel of fallback?.channels ?? []) {
      try {
        await fallback?.send(channel, { key, url, ...relayFallbackContent(channel, kind, lines) });
        return { outcome: "sent", via: channel };
      } catch (error) {
        if (providerOutcomeUncertain(error)) {
          logFailure(`Relay alert ${channel} fallback outcome unknown`)(error);
          return { outcome: "uncertain" };
        }
        logFailure(`Relay alert ${channel} fallback failed`)(error);
      }
    }
    console.warn(`[ticket-desk] Relay alert (${kind}) reached Kyle on no channel`);
    return { outcome: "failed" };
  }

  /**
   * Text a Relay alert to Kyle's phone. It is logged as pending before the
   * send, so it is never on his phone without a record: if the log fails,
   * nothing is texted. `failed` covers every reason nothing was texted,
   * a disabled gateway included. An `uncertain` text stays pending. Never
   * throws.
   */
  async function textRelayAlert(alert: RelayAlertDraft): Promise<"sent" | "failed" | "uncertain"> {
    const to = config.kylePersonalPhone;
    if (!to) return "failed";
    let alertId: string;
    try {
      alertId = await store.startRelayAlert({ ...alert, sentAt: nowIso() });
    } catch (error) {
      logFailure("Relay alert record failed; alert not texted")(error);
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
      console.warn("[ticket-desk] Kyle's phone opted out; Relay alert not texted");
      await store.discardRelayAlert(alertId).catch(logFailure("Relay alert record failed"));
      return "failed";
    }
    // If this save fails the alert stays pending in the log.
    await store
      .finishRelayAlert(alertId, sent.providerMessageId)
      .catch(logFailure("Relay alert record failed"));
    return sent.providerMessageId ? "sent" : "failed";
  }

  /**
   * Send an alert no follow-up retries, at most once per subject. It is
   * recorded as `sending` first, so a request that dies mid-send is never
   * followed by a second send. One that definitely didn't go out stays
   * owed for `retryFailedRelayAlerts`. A repeat for the same subject sends
   * nothing and reports how the alert stands. Never throws.
   */
  async function deliverRelayAlert(alert: RelayAlertDraft): Promise<RelayAlertOutcome> {
    let started: Awaited<ReturnType<TicketStore["startRelayDelivery"]>>;
    try {
      started = await store.startRelayDelivery(alert, nowIso());
    } catch (error) {
      logFailure("Relay alert delivery record failed")(error);
      // The Bank document sweep asks again; nothing else would.
      return alert.bankDocumentId ? "failed" : (await sendRelayAlert(alert)).outcome;
    }
    const { claimed, delivery } = started;
    if (claimed) return attemptRelayDelivery(delivery);
    switch (delivery.state) {
      case "delivered":
        return "sent";
      case "sending":
      case "uncertain":
        return "uncertain";
      case "owed":
      case "abandoned":
        return "failed";
    }
  }

  /** One attempt as the holder of `delivery`. Never throws. */
  async function attemptRelayDelivery(delivery: RelayDelivery): Promise<RelayAlertOutcome> {
    const result = await sendRelayAlert(delivery.alert);
    const outcome: RelayDeliveryOutcome =
      result.outcome === "sent"
        ? { state: "delivered", via: result.via }
        : result.outcome === "uncertain"
          ? { state: "uncertain" }
          : { state: delivery.attempts >= RELAY_DELIVERY_MAX_ATTEMPTS ? "abandoned" : "owed" };
    // Unrecorded, it stays `sending` and is never sent again.
    const finish = () => store.finishRelayDelivery(delivery, outcome, nowIso());
    await finish().catch(finish).catch(logFailure("Relay alert delivery outcome not recorded"));
    return result.outcome;
  }

  /**
   * Get a notice to Kyle (not an alert: it is never logged) about a
   * Ticket. Returns the same outcomes as `sendRelayAlert`. Never throws.
   */
  async function noticeToKyle(ticket: DeskTicket, body: string): Promise<RelayAlertOutcome> {
    const to = config.kylePersonalPhone;
    if (to) {
      try {
        const sent = await sms.send({ to, body });
        if (sent.providerMessageId) return "sent";
      } catch (error) {
        if (sendMayHaveGoneOut(error)) {
          logFailure("Relay notice outcome unknown")(error);
          return "uncertain";
        }
        logFailure("Relay notice failed")(error);
      }
    }
    const url = adminTicketUrl(config.siteUrl, ticket.id);
    return (await fallbackToKyle("notion_check", `relay-notion_check-${ticket.id}`, [body], url)).outcome;
  }

  /**
   * Deliver Kyle's public reply on the Ticket's Channel: a text for Text
   * Tickets, otherwise an email to the client contacts (never its author).
   * Never throws. Returns false only when it didn't reach the client at
   * all (the text wasn't sent and every email failed).
   */
  async function deliverKyleReply(
    ticket: DeskTicket,
    author: DeskAuthor,
    body: string,
    messageId: string,
  ): Promise<boolean> {
    // A Logged ticket is silent: no reply text or email reaches the client.
    if (!messagesClient(ticket.channel)) return true;
    if (ticket.channel !== "text") return emailClientContacts(ticket, author, body);

    const reply = { messageId, authorId: author.id };
    if (await textReplyToClient(ticket, body, "reply", reply)) return true;
    // Once an email went out, the conversation shows it went by email instead.
    return emailClients(ticket, { kind: "reply", authorEmail: author.email, body }, author.email, () =>
      store
        .recordTicketReplyEmailFallback({
          ticketId: ticket.id,
          ticketMessageId: messageId,
          organizationId: ticket.organizationId,
          body,
          authorId: author.id,
          at: nowIso(),
        })
        .catch(logFailure("ticket reply email fallback record failed")),
    );
  }

  /** Email a public message to the client contacts, never its author. */
  async function emailClientContacts(ticket: DeskTicket, author: DeskAuthor, body: string): Promise<boolean> {
    if (!messagesClient(ticket.channel)) return true;
    return emailClients(ticket, { kind: "reply", authorEmail: author.email, body }, author.email);
  }

  /**
   * The first Relay alert about a new Ticket, as a step of its follow-up.
   * The attempt is recorded before the send and the alert marked settled
   * only after it. A send that definitely failed clears the attempt, so
   * the alert stays owed and the next resume sends it. A timeout, or an
   * attempt an earlier request left with no outcome, may have reached
   * Kyle and is never sent again. Returns whether it is settled. Never
   * throws.
   */
  async function alertKyleAboutNewTicket(
    ticket: DeskTicket,
    followUp: TicketFollowUp,
    flags: string[],
  ): Promise<boolean> {
    // Nothing Kyle opens himself (a Convert, an assignment, a Logged ticket) alerts him.
    if (followUp.kind !== "new_ticket" || !sendsRelayAlert(ticket.channel)) return true;
    if (followUp.kyleAlert === "settled") return true;
    try {
      if (followUp.kyleAlert === "attempted") {
        console.warn(`[ticket-desk] Relay alert for #${ticket.number} may have gone out; not sent again`);
        await store.settleTicketFollowUpAlert(ticket.id, "settled");
        return true;
      }
      // The code before follow-ups alerted without marking them, for Tickets
      // opened between that migration and the deploy. Only a sent alert
      // counts. An owed follow-up's own pending row is a definite failure
      // the log couldn't record, and must stay retryable; its uncertain
      // sends keep their attempt mark and never get here.
      if (await store.hasNewTicketAlert(ticket.id)) {
        await store.settleTicketFollowUpAlert(ticket.id, "settled");
        return true;
      }
      // Someone else started it: theirs to settle, so this stays open.
      if (!(await store.startTicketFollowUpAlert(ticket.id))) return false;
      // Only the first alert for a Ticket carries its triage flags.
      const outcome = await relayToKyle(ticket, newTicketAlertText(ticket), null, flags);
      const settled = outcome !== "failed";
      await store.settleTicketFollowUpAlert(ticket.id, settled ? "settled" : "failed");
      return settled;
    } catch (error) {
      logFailure("new ticket alert failed")(error);
      return false;
    }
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

  /** Every text Convert moved into the Ticket, oldest first; undefined when none is left. */
  async function convertedDescription(ticketId: string): Promise<string | undefined> {
    const texts = await store.listConvertedTexts(ticketId);
    return texts.length > 0 ? texts.join("\n\n") : undefined;
  }

  /**
   * The rest of a new Ticket's follow-up, as the holder of its claim:
   * triage (unless already triaged; what a resume needs from it is saved on
   * the follow-up before the Ticket is marked triaged), Kyle's Relay alert
   * for a new Portal Ticket, the Notion task (at
   * most one per Ticket), and the welcome text when the assignment saved
   * the number (once per number). The follow-up is marked done only when
   * triage ran (or is off) and nothing failed; otherwise it stays open for
   * a retry of the request or the daily sweep (`resumeUnfinishedFollowUps`)
   * once the claim's lease runs out, which skips whatever an earlier run
   * finished. `known` is what the request that opened the Ticket already
   * has; a resume reads it. Never throws.
   */
  async function finishFollowUp(
    ticket: DeskTicket,
    followUp: TicketFollowUp,
    known?: NewTicketTriageContext,
  ) {
    try {
      let triage: FollowUpTriage | null = followUp.triage;
      let triaged = ticket;
      let triageComplete = true;
      if (!ticket.aiTriagedAt) {
        const context: NewTicketTriageContext | null =
          known ??
          (followUp.kind === "new_ticket"
            ? await store.getNewTicketTriageContext(ticket).catch((error: unknown) => {
                logFailure("triage context read failed")(error);
                return null;
              })
            : { billingType: await textTicketBillingType(ticket), attachmentNames: [] });
        const run = !context ? { summary: null, complete: false } : await triageTicket(
          ticket,
          context.billingType,
          context.attachmentNames,
          (found) =>
            store.saveTicketFollowUpTriage(ticket.id, {
              summary: found.summary ?? null,
              flags: relayTriageFlags(found),
            }),
          // A converted Ticket's description is only its first text, often
          // a greeting: triage reads the whole Pending group.
          followUp.kind === "convert" ? () => convertedDescription(ticket.id) : undefined,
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
      // Side by side, so both fit in the request after a slow triage.
      const [alertOk, notionOk] = await Promise.all([
        alertKyleAboutNewTicket(ticket, followUp, triage?.flags ?? []),
        startNotionTask(triaged, triage?.summary ?? null),
      ]);
      let welcomeOk = true;
      if (followUp.welcomePhone) {
        try {
          const welcome = await desk.welcomeContactNumber(followUp.welcomePhone);
          // A gateway error is retried; disabled texting or an opt-out isn't.
          welcomeOk = !(welcome.status === "not_sent" && welcome.failed);
        } catch (error) {
          welcomeOk = false;
          logFailure("welcome text failed")(error);
        }
      }
      if (triageComplete && alertOk && notionOk && welcomeOk) {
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

  /**
   * The follow-up saved with a Ticket this request just opened. Claimed
   * after the response; if the claim fails or this request dies, the daily
   * sweep resumes it. Never throws.
   */
  function startNewTicketFollowUp(ticket: DeskTicket, known: NewTicketTriageContext) {
    return async () => {
      try {
        const followUp = await store.claimTicketFollowUp(ticket.id);
        if (followUp) await finishFollowUp(ticket, followUp, known);
        else console.warn(`[ticket-desk] no follow-up to claim for new ticket #${ticket.number}`);
      } catch (error) {
        logFailure(`follow-up claim for new ticket #${ticket.number} failed; left for the sweep`)(error);
      }
    };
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
          emailClientContacts(ticket, input.author, input.body),
        ]);
      } else {
        await deliverKyleReply(ticket, input.author, input.body, message.id);
      }
    }

    return { status: "posted", messageId: message.id, attachmentsFailed };
  }

  /**
   * Alert Kyle about a client's text: the client, the contact, an excerpt
   * and a link (the Ticket it joined, or the client's conversation for a
   * Pending text). Every client text alerts, whatever the Ticket's Channel:
   * a Business-number text that joins a Logged ticket still alerts, or
   * nobody would see it. Never throws.
   */
  async function alertKyleAboutText(
    contact: TextContact,
    body: string,
    joined: { ticket: DeskTicket; messageId: string } | null,
    conversationMessageId: string,
  ) {
    const alertBody = formatClientTextAlert({
      organizationName: joined?.ticket.organizationName ?? contact.organizationName,
      contactName: contact.contactName,
      ticketNumber: joined?.ticket.number ?? null,
      text: body,
      url: joined
        ? adminTicketUrl(config.siteUrl, joined.ticket.id)
        : adminConversationUrl(config.siteUrl, contact.organizationId),
    });
    await deliverRelayAlert(
      joined
        ? { ticketId: joined.ticket.id, messageId: joined.messageId, body: alertBody }
        : { ticketId: null, conversationMessageId, messageId: null, body: alertBody },
    );
  }

  /**
   * A saved client's text, written in one transaction
   * (`receiveClientTextIntake`): the claim, the conversation message, and
   * when it joins an Open or Waiting-on-client Ticket, the Ticket message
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

  /** Send Kyle an "[unknown]" Relay alert and log it. Never throws. */
  async function relayUnmatchedToKyle(unmatched: UnmatchedText) {
    await deliverRelayAlert({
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
   * text joins an Open or Waiting Ticket or becomes a Pending text; any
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
   * ticket is silent.
   */
  async function notifyClientDone(ticket: DeskTicket) {
    if (!messagesClient(ticket.channel)) return;
    const texted =
      ticket.channel === "text" && (await textReplyToClient(ticket, doneText(ticket.number), "done"));
    if (texted) return;
    await emailClients({ ...ticket, status: "done" }, { kind: "done" });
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
        priority: NEW_TICKET_PRIORITY,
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

      const followUp = startNewTicketFollowUp(ticket, {
        billingType: input.organization.billingType,
        attachmentNames: attachmentsFailed ? [] : files.map((file) => file.name),
      });

      return { status: "created", ticket, followUp, attachmentsFailed };
    },

    /**
     * A text from a saved client number to the Business number lands in the
     * client's text conversation (the Inbox). It joins the client's most
     * recently active Open or Waiting-on-client Ticket (Waiting goes back to
     * Open); otherwise it is a Pending text. A text never joins or reopens a
     * Done Ticket, and the client gets no automated reply. Kyle gets an
     * alert either way. A number not saved to any client becomes an
     * Unmatched text and Kyle gets an "[unknown]" alert.
     */
    async receiveClientText(input: ClientTextInput): Promise<ClientTextResult> {
      if (config.kylePersonalPhone && input.from === config.kylePersonalPhone) {
        return { status: "personal_number" };
      }
      const keyword = input.mediaCount === 0 ? carrierKeyword(input.body) : null;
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
      const keyword = carrierKeyword(input.body);
      if (keyword) {
        const handled = await handleCarrierKeyword(
          { from, body: input.body, providerMessageId: input.providerMessageId, mediaCount: 0 },
          keyword,
        );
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
        priority: NEW_TICKET_PRIORITY,
        category: null,
        title: input.title,
        description: input.sharedText,
        createdAt: nowIso(),
      });

      // Triage and the Notion task. No Relay alert: Kyle logged it himself.
      const followUp = startNewTicketFollowUp(ticket, {
        billingType: input.organization.billingType,
        attachmentNames: [],
      });

      return { ticket, followUp };
    },

    /**
     * Text a number from the Business number, unless it opted out. Use this
     * (never the gateway) for any new kind of desk text.
     */
    sendText,

    /**
     * Client setup saved a new contact number: send the welcome text, once
     * per number. A welcome that wasn't sent (texting off, a failure) is not
     * counted, so a later save or Kyle's resend can send it.
     */
    async welcomeContactNumber(phoneE164: string): Promise<WelcomeTextResult> {
      if (await store.isTextOptedOut(phoneE164)) return { status: "opted_out" };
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
     * throws. Sent at most once per document; a failed one is retried by
     * `retryFailedRelayAlerts` (see deliverRelayAlert).
     */
    alertBankDocumentReceived(input: {
      bankDocumentId: string;
      organizationId: string;
      organizationName: string;
    }): Promise<RelayAlertOutcome> {
      return deliverRelayAlert({
        ticketId: null,
        bankDocumentId: input.bankDocumentId,
        messageId: null,
        body: formatBankDocumentAlert(
          input.organizationName,
          adminBankDocumentsUrl(config.siteUrl, input.organizationId),
        ),
      });
    },

    /** Kyle resends the welcome text from the admin. Opted-out numbers get nothing. */
    async resendWelcomeText(phoneE164: string): Promise<SendTextResult> {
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
     * Kyle assigned an Unmatched text to a client: the number is saved to a
     * contact (so the next text matches automatically) and every held text
     * from it moves into the client's conversation as a Pending text. No
     * Ticket, triage or Notion task until Kyle converts, and no alert: Kyle
     * acted himself. A newly saved number gets the welcome text after the
     * response.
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
     * the client's Pending texts answered. A repeated `requestId` (a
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
        fromNumber: config.businessNumber,
        at,
      });
      switch (claim.status) {
        case "duplicate":
          return repeatedClaim(claim);
        case "conflict":
          return { status: "conflict" };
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
    }): Promise<DismissPendingTextsResult> {
      return { status: await store.archivePendingGroup(input) };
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
        at: nowIso(),
      });
      if (converted.status === "not_found") return converted;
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
      const attached = await store.attachPendingGroup({ ...input, at: nowIso() });
      if (attached.status !== "attached") return attached;
      if (attached.previousStatus === "done") await reopenNotionTask(attached.ticket.id);
      return {
        status: "attached",
        ticketId: attached.ticket.id,
        reopened: attached.previousStatus !== "open",
      };
    },

    /** Kyle replied (admin screen or email), publicly or as an internal note. */
    recordKyleReply(input: KyleReplyInput): Promise<ReplyResult> {
      return postReply(input, input.visibility, false);
    },

    /**
     * Kyle set the Ticket state. Only Done tells the client, once. Leaving
     * Done sets the Notion task back to To do, as a client's reopen does.
     */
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
      await store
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
        .catch(logFailure("status note insert failed"));

      if (plan.notifyClientDone) await notifyClientDone(ticket);
      // The write above marked the reset pending in the same transaction.
      // Resetting now lets a Done Kyle sets in Notion next count as new.
      if (ticket.status === "done") await reopenNotionTask(ticket.id);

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
     * The daily sweep: try again the Relay alerts from the last 7 days that
     * definitely reached Kyle on no channel. New Tickets' alerts aren't
     * among them: `resumeUnfinishedFollowUps` retries those. With a
     * `deadline` (epoch ms) it starts no alert after it. Never throws.
     */
    async retryFailedRelayAlerts(
      options: { deadline?: number } = {},
    ): Promise<{ retried: number; delivered: number; errors: number }> {
      const result = { retried: 0, delivered: 0, errors: 0 };
      let owed: RelayDelivery[];
      try {
        const since = new Date(clock.now().getTime() - RELAY_DELIVERY_RETRY_MS).toISOString();
        owed = await store.listOwedRelayDeliveries(since, RELAY_DELIVERY_SWEEP_LIMIT);
      } catch (error) {
        logFailure("Relay alert sweep failed")(error);
        return { ...result, errors: 1 };
      }
      for (const { id } of owed) {
        if (options.deadline !== undefined && clock.now().getTime() >= options.deadline) break;
        try {
          const delivery = await store.claimRelayDelivery(id, nowIso());
          if (!delivery) continue;
          result.retried += 1;
          if ((await attemptRelayDelivery(delivery)) === "sent") result.delivered += 1;
        } catch (error) {
          result.errors += 1;
          logFailure("Relay alert retry failed")(error);
        }
      }
      return result;
    },

    /**
     * The daily sweep: finish follow-ups (assignments, converts and other new
     * Tickets) made in the last 7
     * days that are not done and that nobody holds (their request died, or
     * triage, the Relay alert, the Notion task or the welcome text failed). With a `deadline` (epoch ms, by the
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
     * Bring Notion's task Status back to the desk (ADR-0001), run on a
     * schedule. A task newly Done in Notion sets its Ticket to Done, which
     * sends the single Done notice. Nothing else syncs from Notion.
     *
     * A task with a reset pending (its Done Ticket was reopened and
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
          const completed = await store.completeTicketFromNotion({
            ticketId: ticket.id,
            expectedRevision: task.ticketRevision,
            at: nowIso(),
            note: statusNote(ticket.status, "done"),
          });
          if (!completed) continue;
          result.done += 1;
          await notifyClientDone(ticket);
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
