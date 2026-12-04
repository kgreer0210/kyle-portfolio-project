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
  RelayReplyClaim,
  RelayReplyRejection,
  SmsGateway,
  TextContact,
  ClientTextConfirmation,
  FollowUpTriage,
  HeldAnswerAuthorization,
  HeldConversation,
  NotionTaskCreateClaim,
  RelayAlert,
  TicketFollowUp,
  TicketStore,
  TriageEmailSummary,
  UnmatchedText,
  UnmatchedTextOutcome,
} from "@/lib/ticketDesk/ports";
import type { HeldAnswerRefusal } from "@/lib/ticketDesk/rules";
import {
  carrierKeyword,
  type CarrierKeyword,
  formatHeldAlert,
  formatHeldAnswerNotSentNotice,
  formatHeldAnswerUncertainNotice,
  formatHeldIgnoredNotice,
  formatHeldNotIgnoredNotice,
  formatRelayAlert,
  formatUnmatchedAlert,
  heldLabel,
  heldTextsTriageDescription,
  isIgnoreReply,
  messagesClient,
  newTicketAlertText,
  parseRelayReply,
  providerOutcomeUncertain,
  RELAY_REPLY_WINDOW_MS,
  relayTriageFlags,
  sendsRelayAlert,
  TEXT_JOIN_WINDOW_MS,
  textBodyWithMedia,
  textJoinsTicket,
  textTicketTitle,
} from "@/lib/ticketDesk/rules";
import { errorSummary } from "@/lib/safeError";
import { planTicketStatusChange } from "@/lib/ticketStatus";
import {
  assessBillability,
  formatTriageNote,
  resolveTriagedCategory,
  resolveTriagedPriority,
  TRIAGE_DESCRIPTION_MAX_CHARS,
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

/**
 * How long a client text's confirmed send is reserved
 * (`desk_confirm_client_text`). A held answer's attempt younger than this
 * may still be running in another request, so a duplicate delivery of the
 * same reply leaves it alone.
 */
const CLIENT_TEXT_RESERVATION_MS = 60 * 1000;

/**
 * A duplicate delivery of one of Kyle's held answers found the first one
 * still running. Nothing is logged or settled: the request fails so Twilio
 * retries it later, when the first has settled it (or is stale).
 */
class HeldAnswerInProgressError extends Error {
  constructor() {
    super("held answer already in progress");
    this.name = "HeldAnswerInProgressError";
  }
}

/*
 * Every text a client can get from the Business number. Each names the
 * brand, because carriers check the campaign's sample messages against
 * what is sent. Kyle's own replies on a Text Ticket are sent as he wrote
 * them.
 */

/** Sent once, when Kyle approves a client's held texts into a new Ticket without words of his own. */
export const TEXT_ACKNOWLEDGEMENT = "KYGR Solutions: Got it — I'll follow up shortly. — Kyle";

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
 * Service's Advanced Opt-Out settings (AGENTS.md, "Texting opt-out and the
 * welcome text"); they live here so the copy has one home and a test.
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
  /**
   * `failed`: the gateway refused it (worth retrying), not merely disabled.
   * `uncertain`: it may have gone out (a timeout), so it is never resent.
   */
  | { status: "not_sent"; failed?: true; uncertain?: true };

export type WelcomeTextResult = SendTextResult | { status: "already_sent" };

export interface ClientTextInput {
  /** Sender number in E.164, as the SMS provider reports it. */
  from: string;
  body: string;
  /** Provider message ID (Twilio MessageSid), so retries open nothing twice. */
  providerMessageId: string;
  /** Images and other media attached (MMS); noted but not stored. */
  mediaCount: number;
}

export type ClientTextResult =
  /**
   * A Held text (ADR-0003): it would have opened a new Ticket, so it waits
   * for Kyle. Nothing is sent to the client; Kyle gets a held-text alert.
   * `isNew` when it started the conversation.
   */
  | { status: "held"; conversation: HeldConversation; isNew: boolean }
  | { status: "joined"; ticket: DeskTicket; messageId: string }
  | { status: "duplicate" }
  /** A number not saved to any client: an Unmatched text, not a Ticket. */
  | { status: "unmatched"; unmatchedText: UnmatchedText }
  /** Kyle's own phone: his texts are Relay replies, never client Tickets. */
  | { status: "personal_number" }
  /** STOP and START set or clear the number's opt-out; HELP gets a contact reply. */
  | { status: "carrier_keyword"; keyword: CarrierKeyword };

export interface RelayReplyInput {
  body: string;
  /** Provider message ID (Twilio MessageSid), so retries post once. */
  providerMessageId: string;
}

export type RelayReplyResult =
  | { status: "relayed"; ticket: DeskTicket; messageId: string }
  | {
      status: "split";
      /** The new Ticket made from the client's latest text. */
      ticket: DeskTicket;
      from: DeskTicket;
      messageId: string | null;
      /** Triage and the Notion task for the new Ticket; run it after the response. */
      followUp: () => Promise<void>;
    }
  /**
   * `#ok`: a held conversation became one Text Ticket. The client already
   * got the acknowledgement or Kyle's words (`messageId`, if he wrote
   * any). `followUp` runs triage, Kyle's numbered alert and the Notion
   * task; run it after the response. A second `#ok` on an approved
   * conversation opens nothing and resumes an unfinished follow-up.
   */
  | {
      status: "approved";
      ticket: DeskTicket;
      heldConversationId: string;
      messageId: string | null;
      followUp: () => Promise<void>;
    }
  /** IGNORE answering an "[unknown]" alert: the Unmatched text is dismissed. */
  | { status: "ignored"; unmatchedTextId: string }
  /** IGNORE or `#H7 IGNORE`: the held conversation is ignored; nothing reaches the client. */
  | { status: "ignored"; heldConversationId: string }
  /**
   * Kyle's words were texted to a held conversation's client (a plain
   * reply to its alert, or `#H7 …`): no Ticket, the conversation is
   * answered. `uncertain` when the send's outcome is unknown (Kyle was told).
   */
  | { status: "answered"; conversation: HeldConversation; uncertain: boolean }
  | { status: "rejected"; reason: RelayReplyRejection }
  /** STOP, START or HELP from Kyle's phone: handled as a keyword, never relayed. */
  | { status: "carrier_keyword"; keyword: CarrierKeyword }
  /**
   * Already logged (a retried webhook). `followUp` resumes a split's
   * unfinished follow-up; run it after the response.
   */
  | { status: "duplicate"; followUp?: () => Promise<void> };

/** Texted to Kyle when his reply is not delivered. Never logged as an alert. */
export const relayRejectionNotices: Record<RelayReplyRejection, string> = {
  no_recent_alert: "Not sent: that reply doesn't answer a ticket alert from the last 7 days.",
  unknown_ticket: "Not sent: there's no ticket with that number.",
  empty: "Not sent: the reply was empty.",
  nothing_to_split: "Not split: there's no later client text on that ticket to split off.",
  no_admin_profile: "Not sent: no admin profile to post the reply as.",
  unmatched_text:
    "Not sent: that alert was a text from an unknown number. Reply IGNORE to dismiss it, or assign it to a client in the admin.",
  already_assigned: "Not ignored: that text was already assigned to a client.",
  unconfirmed_alert:
    "Not sent: your latest alert may not have gone through, so this reply could answer the wrong ticket. Start it with the ticket number, like #12.",
  held_settled: "Not ignored: that held text was already settled, so I left it as it was.",
  unknown_held: "Not sent: there's no held text with that H number.",
  held_not_sendable: "Not sent: I couldn't text your answer, so nothing went to the client. It's still waiting.",
  not_held_alert:
    "Not approved: your latest alert isn't a held text. Name the held text, like #ok H7.",
  held_ignored: "Not approved: you dismissed that held text, so I didn't make a ticket.",
  held_answered: "Not approved: you already answered that held text, so I didn't make a ticket.",
};

/**
 * A Ticket's Notion task whose create may have happened but isn't linked
 * (Notion's answer was lost, or saving the link failed): it is never
 * created again, so Kyle checks by hand.
 */
export function notionTaskUncertainNotice(ticketNumber: number): string {
  return `Check Notion: the task for #${ticketNumber} may not have been made or linked. Add it by hand if it's missing.`;
}

/** A resumed `#new` split whose reply can't be read back (deleted message or no admin profile). */
export function followUpReplyLostNotice(ticketNumber: number): string {
  return `Not sent: your reply on #${ticketNumber} couldn't be read back. Send it again from the admin.`;
}

/**
 * A resumed `#new` split whose reply was being sent when its request died:
 * it may have gone out, so it is never sent again.
 */
export function followUpReplyUncertainNotice(ticketNumber: number): string {
  return `Check #${ticketNumber}: your reply may not have reached the client. Send it again from the admin if not.`;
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
      ticket: DeskTicket;
      /** Triage, the Notion task and the welcome text; run it after the response. */
      followUp: () => Promise<void>;
    }
  | { status: "not_found" }
  | {
      status: "already_resolved";
      outcome: Exclude<UnmatchedTextOutcome, "pending">;
      /** Resumes an earlier assignment's unfinished follow-up; run it after the response. */
      followUp?: () => Promise<void>;
    }
  /** The number is saved to another client already. */
  | { status: "number_taken" };

export type IgnoreUnmatchedTextResult =
  | { status: "ignored" }
  | { status: "not_found" }
  | { status: "already_resolved"; outcome: Exclude<UnmatchedTextOutcome, "pending"> };

export type IgnoreHeldTextResult =
  | { status: "ignored" }
  | { status: "not_found" }
  | { status: "already_settled"; state: "approved" | "answered" };

/** Input to the admin's Ignore on a held conversation (#181). */
export interface IgnoreHeldTextInput {
  heldConversationId: string;
  /** The admin's profile ID, for the admin record. */
  settledBy: string;
}

/** Input to the admin's Approve on a held conversation (#181). */
export interface ApproveHeldTextInput {
  heldConversationId: string;
  /** The approving admin: the record's settler and the acknowledgement's sender. */
  admin: DeskAuthor;
}

export type ApproveHeldTextResult =
  | {
      status: "approved";
      ticket: DeskTicket;
      /** Triage, then the Notion task (no Relay alert); run it after the response. */
      followUp: () => Promise<void>;
    }
  | {
      /** Approved already (by SMS or the admin): no second Ticket. */
      status: "already_approved";
      ticket: DeskTicket;
      /** Resumes the approval's unfinished follow-up; run it after the response. */
      followUp: (() => Promise<void>) | null;
    }
  | { status: "already_settled"; state: "answered" | "ignored" }
  | { status: "not_found" };

/** What one Notion sync run did (no Ticket content). */
export interface NotionSyncResult {
  checked: number;
  /** Tickets set to Done because their task is Done in Notion. */
  done: number;
  /** Tasks set back to To do after an earlier attempt failed. */
  reopened: number;
  errors: number;
}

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

/**
 * The SMS gateway as the desk sees it: nothing reaches a number that texted
 * STOP (until START) or is saved with texting turned off. Every desk text
 * goes through this, so a new kind of text (Done notices, alerts) can't
 * skip either check.
 */
function withOptOuts(gateway: SmsGateway, store: TicketStore) {
  return {
    async send(message: { to: string; body: string }) {
      if (await store.isTextOptedOut(message.to)) {
        console.info("[ticket-desk] text to an opted-out number suppressed");
        return { providerMessageId: null, optedOut: true, textingOff: false };
      }
      if (await store.isTextingDisabled(message.to)) {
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

  /** Send a text unless the number opted out. Never throws. */
  async function sendText(message: { to: string; body: string }): Promise<SendTextResult> {
    try {
      const { providerMessageId, optedOut, textingOff } = await sms.send(message);
      if (optedOut) return { status: "opted_out" };
      if (textingOff) return { status: "texting_off" };
      return providerMessageId ? { status: "sent" } : { status: "not_sent" };
    } catch (error) {
      logFailure("text failed")(error);
      return providerOutcomeUncertain(error)
        ? { status: "not_sent", uncertain: true }
        : { status: "not_sent", failed: true };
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
   */
  async function emailClients(
    ticket: DeskTicket,
    email: { kind: "reply"; authorEmail: string; body: string } | { kind: "done" },
    exclude?: string,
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
    return attempted === 0 || failed < attempted;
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
  ): Promise<boolean> {
    return (await textClientGuarded(ticket, body, kind, "emailing")) === "sent";
  }

  /**
   * `textReplyToClient`'s guarded send, saying how it ended (`then`: what
   * the caller does next, for the log):
   * - `sent`: Twilio took it;
   * - `not_sendable`: nothing was sent, and retrying won't change that
   *   (no number, a former contact, texting off, opted out, the gateway
   *   disabled);
   * - `failed`: nothing was sent, but a retry may send it (a failed
   *   authorization or re-check, or Twilio refused it);
   * - `uncertain`: it may have gone out (`providerOutcomeUncertain`).
   * Never throws.
   */
  async function textClientGuarded(
    ticket: DeskTicket,
    body: string,
    kind: "reply" | "done",
    then: string,
  ): Promise<"sent" | "not_sendable" | "failed" | "uncertain"> {
    let authorization: ClientTextAuthorization;
    try {
      authorization = await store.authorizeClientText({
        ticketId: ticket.id,
        organizationId: ticket.organizationId,
        kind,
        at: nowIso(),
      });
    } catch (error) {
      logFailure(`text authorization failed for ticket #${ticket.number}; ${then}`)(error);
      return "failed";
    }
    if (authorization.status !== "authorized") {
      console.info(
        `[ticket-desk] text on ticket #${ticket.number} not authorized (${authorization.status}); ${then}`,
      );
      return "not_sendable";
    }
    let confirmation: ClientTextConfirmation;
    try {
      confirmation = await store.confirmClientText({
        outboundId: authorization.outboundId,
        organizationId: ticket.organizationId,
      });
    } catch (error) {
      logFailure(`text re-check failed for ticket #${ticket.number}; ${then}`)(error);
      return "failed";
    }
    if (confirmation.status !== "confirmed") {
      console.info(
        `[ticket-desk] text on ticket #${ticket.number} stopped at the re-check (${confirmation.status}); ${then}`,
      );
      return "not_sendable";
    }
    let providerMessageId: string | null = null;
    let failure: "failed" | "uncertain" | null = null;
    try {
      // The raw gateway: the re-check above checked the opt-out and
      // texting switch under the number's lock, and re-reading them here,
      // outside it, is the race it closes.
      ({ providerMessageId } = await ports.sms.send({ to: confirmation.to, body }));
    } catch (error) {
      failure = providerOutcomeUncertain(error) ? "uncertain" : "failed";
      logFailure(`text failed on ticket #${ticket.number}; ${then}`)(error);
    }
    if (failure === "uncertain") {
      // It may be on the client's phone: the row stays `sending`, never
      // marked not sent.
      return failure;
    }
    await store
      .recordClientTextResult(authorization.outboundId, providerMessageId)
      .catch(logFailure("client text result record failed"));
    if (failure) return failure;
    if (!providerMessageId) {
      console.warn(`[ticket-desk] text not sent on ticket #${ticket.number}; ${then}`);
      return "not_sendable";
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
    return sendRelayAlert({ ticketId: ticket.id, messageId, body: formatRelayAlert(ticket, text, flags) });
  }

  /**
   * Text a Relay alert to Kyle's phone. It is logged as pending before the
   * send, so it is never on his phone without a record: if the log fails,
   * nothing is sent (`failed`). Until Twilio's answer is recorded, a plain
   * reply from Kyle isn't routed by an older alert (it may answer this
   * one). Returns:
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
      if (providerOutcomeUncertain(error)) {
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
    // If this save fails the alert stays pending: plain replies then ask
    // Kyle for the ticket number instead of reaching an older alert.
    await store
      .finishRelayAlert(alertId, sent.providerMessageId)
      .catch(logFailure("Relay alert record failed"));
    return "sent";
  }

  /** Text Kyle a notice (not an alert: it is never logged, so it can't be answered). */
  async function noticeToKyle(body: string) {
    const to = config.kylePersonalPhone;
    if (!to) return;
    await sms.send({ to, body }).catch(logFailure("Relay notice failed"));
  }

  /**
   * Deliver Kyle's public reply on the Ticket's Channel: a text for Text
   * Tickets, otherwise an email to the client contacts (never its author).
   * Never throws. Returns false only when it didn't reach the client at
   * all (the text wasn't sent and every email failed).
   */
  async function deliverKyleReply(ticket: DeskTicket, author: DeskAuthor, body: string): Promise<boolean> {
    // A Logged ticket is silent: no reply text or email reaches the client.
    if (!messagesClient(ticket.channel)) return true;
    if (ticket.channel === "text" && (await textReplyToClient(ticket, body, "reply"))) return true;
    return emailClientContacts(ticket, author, body);
  }

  /** Email a public message to the client contacts, never its author. */
  async function emailClientContacts(ticket: DeskTicket, author: DeskAuthor, body: string): Promise<boolean> {
    if (!messagesClient(ticket.channel)) return true;
    return emailClients(ticket, { kind: "reply", authorEmail: author.email, body }, author.email);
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
   * `TEXT_ACKNOWLEDGEMENT` for a bare approval, by SMS only, through the
   * guarded client-text path (`textClientGuarded`, like Kyle's replies):
   * authorized for the number that last texted about the Ticket while it
   * is still the client's, then re-checked right before the send. Never
   * emailed. Returns whether it is settled: sent, not sendable (opted out,
   * texting off, number moved) or of unknown outcome (never resent) are
   * settled; a refusal or a failed check is not, so a resume retries it.
   * Never throws.
   */
  async function textAcknowledgement(ticket: DeskTicket): Promise<boolean> {
    const outcome = await textClientGuarded(ticket, TEXT_ACKNOWLEDGEMENT, "reply", "not emailed");
    if (outcome === "failed") console.warn(`[ticket-desk] acknowledgement on #${ticket.number} stays owed`);
    return outcome !== "failed";
  }

  /**
   * A split's reply to the client (or an approval's: Kyle's words, or the
   * SMS-only acknowledgement), at most once and never marked delivered
   * before it was. The attempt is recorded right before the send and the
   * delivery only after it succeeded; a send that fails clears the attempt,
   * so the reply stays owed for the next resume (a webhook retry or the
   * daily sweep). An attempt with no outcome means a request died mid-send:
   * the reply may have gone out, so it is never sent again and Kyle gets a
   * notice to check. Without `reply` (a resume), Kyle's message and author
   * are read back first; a failed read leaves it owed, and a message or
   * author that is gone gets Kyle a notice instead. Returns whether the
   * reply is settled (false: still owed, so the follow-up stays open).
   * Never throws.
   */
  async function deliverFollowUpReply(
    ticket: DeskTicket,
    followUp: TicketFollowUp,
    reply?: { author: DeskAuthor; body: string },
  ): Promise<boolean> {
    // An approval owes the client the acknowledgement when Kyle wrote nothing.
    const owesAcknowledgement = followUp.kind === "approval" && !followUp.replyMessageId;
    if ((!followUp.replyMessageId && !owesAcknowledgement) || followUp.replyDelivered) return true;
    try {
      if (followUp.replyAttempted) {
        await store.settleTicketFollowUpSend(ticket.id, "reply", "sent");
        // Kyle wrote no reply for an acknowledgement: settled silently.
        if (!owesAcknowledgement) await noticeToKyle(followUpReplyUncertainNotice(ticket.number));
        return true;
      }
      if (owesAcknowledgement) {
        // SMS only, at most once: no email fallback, since no Ticket
        // message holds it.
        if (!(await store.startTicketFollowUpSend(ticket.id, "reply"))) return false;
        const settled = await textAcknowledgement(ticket);
        await store.settleTicketFollowUpSend(ticket.id, "reply", settled ? "sent" : "failed");
        return settled;
      }
      let delivery = reply;
      if (!delivery && followUp.replyMessageId) {
        const [message, author] = await Promise.all([
          store.getMessage(followUp.replyMessageId),
          store.findAdminAuthor(),
        ]);
        if (!message || !author) {
          if (!(await store.startTicketFollowUpSend(ticket.id, "reply"))) return false;
          await store.settleTicketFollowUpSend(ticket.id, "reply", "sent");
          await noticeToKyle(followUpReplyLostNotice(ticket.number));
          return true;
        }
        delivery = { author, body: message.body };
      }
      if (!delivery) return true;
      // Someone else started it: theirs to settle. Not settled here, so the
      // follow-up stays open: if that request died, the next resume finds
      // the attempt and tells Kyle.
      if (!(await store.startTicketFollowUpSend(ticket.id, "reply"))) return false;
      const delivered = await deliverKyleReply(ticket, delivery.author, delivery.body);
      await store.settleTicketFollowUpSend(ticket.id, "reply", delivered ? "sent" : "failed");
      if (!delivered) console.warn(`[ticket-desk] reply on #${ticket.number} not delivered; it stays owed`);
      return delivered;
    } catch (error) {
      logFailure("Relay reply delivery failed")(error);
      return false;
    }
  }

  /**
   * Kyle's confirming alert for a split, or the numbered new-Ticket alert
   * (`[#12 Acme] …` with triage flags) for an approval by SMS, like the
   * reply: the attempt is
   * recorded before the send and the alert marked sent only after the
   * gateway took it; a refused send clears the attempt (still owed). A
   * timeout, or an attempt with no outcome, may have gone out and is not
   * sent again. Returns whether it is settled. Never throws.
   */
  async function alertKyleAboutNewTicket(
    ticket: DeskTicket,
    followUp: TicketFollowUp,
    flags: string[],
  ): Promise<boolean> {
    if (followUp.kind === "assignment" || followUp.kyleAlerted) return true;
    try {
      if (followUp.kyleAlertAttempted) {
        await store.settleTicketFollowUpSend(ticket.id, "kyle_alert", "sent");
        return true;
      }
      let text = newTicketAlertText(ticket);
      if (followUp.kind === "split") {
        const from = followUp.splitFromTicketId ? await store.getTicket(followUp.splitFromTicketId) : null;
        text = `Split from #${from?.number ?? "?"}: ${ticket.description}`;
      }
      // Someone else started it: not settled here (see deliverFollowUpReply).
      if (!(await store.startTicketFollowUpSend(ticket.id, "kyle_alert"))) return false;
      // Confirms the new number to Kyle; plain replies now reach the new Ticket.
      const outcome = await relayToKyle(ticket, text, null, flags);
      // An uncertain alert may be on Kyle's phone: never sent twice.
      const settled = outcome !== "failed";
      await store.settleTicketFollowUpSend(ticket.id, "kyle_alert", settled ? "sent" : "failed");
      return settled;
    } catch (error) {
      logFailure("new Ticket alert failed")(error);
      return false;
    }
  }

  /**
   * The rest of a new Ticket's follow-up (`#new` split, assignment or
   * approval), as the holder of its claim, in order: triage (unless
   * already triaged; what a resume needs from it is saved on the follow-up
   * before the Ticket is marked triaged), Kyle's alert for a split or an
   * SMS approval, with triage's flags (marked sent only after it was),
   * then the Notion task (at most one per Ticket), the welcome text for
   * an assignment that saved the number (once per number). The follow-up
   * is marked done only when a split's reply is settled, triage ran (or is
   * off) and nothing failed, and no other request is mid-send on one of
   * its sends; otherwise it stays open for a retry of the request or the daily sweep
   * (`resumeUnfinishedFollowUps`) once the claim's lease runs out, which
   * skips whatever an earlier run finished. Never throws.
   */
  async function finishFollowUp(
    ticket: DeskTicket,
    followUp: TicketFollowUp,
    billingType?: BillingType | null,
    replySettled = true,
  ) {
    try {
      let triage: FollowUpTriage | null = followUp.triage;
      let triaged = ticket;
      let triageComplete = true;
      const toTriage = ticket.aiTriagedAt
        ? null
        : followUp.kind === "approval"
          ? await withEveryHeldText(ticket)
          : ticket;
      // Unreadable held texts: never triaged on the first alone, run again on resume.
      if (!ticket.aiTriagedAt && !toTriage) triageComplete = false;
      if (toTriage) {
        const run = await triageTicket(
          toTriage,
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
      const alertSettled = await alertKyleAboutNewTicket(ticket, followUp, triage?.flags ?? []);
      const notionOk = await startNotionTask(triaged, triage?.summary ?? null);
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
      if (replySettled && triageComplete && alertSettled && notionOk && welcomeOk) {
        await store.markTicketFollowUpDone(ticket.id);
      }
    } catch (error) {
      logFailure("ticket follow-up failed")(error);
    }
  }

  /**
   * What triage reads for a Ticket approved from a held conversation: its
   * description holds only the oldest held text (the rest are client
   * messages), so triage gets every held text, oldest first, within the
   * length triage reads (`heldTextsTriageDescription`). The Ticket itself
   * is unchanged. Null when they can't be read: triage then stays owed.
   */
  async function withEveryHeldText(ticket: DeskTicket): Promise<DeskTicket | null> {
    try {
      const texts = await store.listHeldTextsForTicket(ticket.id);
      if (texts.length < 2) return ticket;
      return {
        ...ticket,
        description: heldTextsTriageDescription(
          texts.map((text) => text.body),
          TRIAGE_DESCRIPTION_MAX_CHARS,
        ),
      };
    } catch (error) {
      logFailure(`held texts for #${ticket.number} unreadable; triage stays owed`)(error);
      return null;
    }
  }

  /**
   * A retry of the request that made a Ticket (`#new`, an assignment, an
   * approval), or
   * the daily sweep, found its follow-up unfinished: claim it if nobody
   * holds it, deliver a split's reply if that is still owed, and return the
   * rest to run after the response. Null when there is nothing to resume
   * (done, held, or no follow-up).
   */
  async function resumeFollowUp(ticketId: string): Promise<(() => Promise<void>) | null> {
    const followUp = await store.claimTicketFollowUp(ticketId);
    if (!followUp) return null;
    const ticket = await store.getTicket(ticketId);
    if (!ticket) return null;
    const replySettled = await deliverFollowUpReply(ticket, followUp);
    return () => finishFollowUp(ticket, followUp, undefined, replySettled);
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
        await deliverKyleReply(ticket, input.author, input.body);
      }
    }

    return { status: "posted", messageId: message.id, attachmentsFailed };
  }

  /**
   * A saved client's text joins their latest Ticket. The claim, the message
   * and the Ticket update commit together (`appendClientText`), so a retried
   * webhook finds the claim and posts nothing; what follows (the Notion
   * reopen, Kyle's Relay alert) never throws. `rerouted` means the number
   * left that client after the lookup: nothing was written, route again.
   */
  async function joinClientText(
    input: ClientTextInput,
    contact: TextContact,
    latest: DeskTicket,
    receivedAt: string,
  ): Promise<ClientTextResult | "rerouted"> {
    const body = textBodyWithMedia(input.body, input.mediaCount);
    const appended = await store.appendClientText({
      claim: { providerMessageId: input.providerMessageId, fromNumber: contact.phoneE164, receivedAt },
      organizationId: contact.organizationId,
      ticketId: latest.id,
      body,
    });
    if (appended.status === "rerouted") return "rerouted";
    if (appended.status === "duplicate") return { status: "duplicate" };

    if (appended.previousStatus === "done") {
      await reopenNotionTask(latest.id);
    }
    await relayToKyle(latest, body, appended.messageId, [], "text");
    return { status: "joined", ticket: latest, messageId: appended.messageId };
  }

  /**
   * A saved client's text that would open a new Ticket becomes a Held text
   * (ADR-0003). The claim and the held text commit together
   * (`holdClientText`), so an interrupted request leaves nothing (the retry
   * holds it) and a retry after the commit finds the claim and alerts
   * nothing twice. The join decision that led here was made from an
   * earlier read; the store makes it again under the client's intake lock,
   * so when another text joined or opened a Ticket in between, this text
   * joins that Ticket. Otherwise it joins the client's waiting held
   * conversation or starts one. Nothing is sent to the client and no
   * triage or Notion task runs: Kyle gets a held-text alert and decides.
   * `rerouted` as for `joinClientText`.
   */
  async function holdClientText(
    input: ClientTextInput,
    contact: TextContact,
    receivedAt: string,
  ): Promise<ClientTextResult | "rerouted"> {
    const held = await store.holdClientText({
      claim: { providerMessageId: input.providerMessageId, fromNumber: contact.phoneE164, receivedAt },
      organizationId: contact.organizationId,
      body: textBodyWithMedia(input.body, input.mediaCount),
      joinSince: new Date(clock.now().getTime() - TEXT_JOIN_WINDOW_MS).toISOString(),
    });
    if (held.status === "rerouted") return "rerouted";
    if (held.status === "duplicate") return { status: "duplicate" };
    if (held.status === "join") return joinClientText(input, contact, held.ticket, receivedAt);

    await relayHeldToKyle(held.conversation, held.heldText.body);
    return { status: "held", conversation: held.conversation, isNew: held.isNew };
  }

  /** Text Kyle a held-text Relay alert (`[held H7 Acme] …`) and log it. Never throws. */
  async function relayHeldToKyle(conversation: HeldConversation, text: string) {
    if (!config.kylePersonalPhone) {
      console.warn("[ticket-desk] KYLE_PERSONAL_PHONE unset; no Relay alert for a held text");
      return;
    }
    await sendRelayAlert({
      ticketId: null,
      heldConversationId: conversation.id,
      messageId: null,
      body: formatHeldAlert(conversation, text),
    });
  }

  type RoutedReply =
    | {
        status: "rejected";
        reason: RelayReplyRejection;
        ticketId: string | null;
        unmatchedTextId?: string;
        heldConversationId?: string;
        /** Its log row is already written (an IGNORE's transaction). */
        logged?: boolean;
        /** Texted to Kyle instead of the reason's standard notice. */
        notice?: string;
        /**
         * The answer send Twilio refused: marked `not_sent` in the log row's
         * own transaction (`recordRelayReply`'s `settles`).
         */
        settlesOutboundId?: string;
      }
    | { status: "duplicate" }
    | Exclude<
        RelayReplyResult,
        { status: "rejected" } | { status: "duplicate" } | { status: "carrier_keyword" }
      >;

  /**
   * Kyle answered an "[unknown]" alert. IGNORE dismisses a pending Unmatched
   * text; once it is assigned, other replies go to its Ticket (returns null);
   * anything else is rejected so nothing reaches an unknown number.
   *
   * IGNORE is one transaction keyed by the reply's MessageSid, checked
   * before anything is dismissed: a retried IGNORE that is now routed to a
   * newer "[unknown]" alert finds its log row and dismisses nothing.
   */
  async function answerUnmatchedAlert(
    unmatched: UnmatchedText,
    claim: RelayReplyClaim,
  ): Promise<RoutedReply | null> {
    const unmatchedTextId = unmatched.id;
    if (isIgnoreReply(claim.body)) {
      const ignored = await store.ignoreUnmatchedTextByRelay({
        claim,
        unmatchedTextId,
        at: nowIso(),
      });
      switch (ignored) {
        case "duplicate":
          return { status: "duplicate" };
        case "ignored":
          return { status: "ignored", unmatchedTextId };
        case "already_assigned":
          return {
            status: "rejected",
            reason: "already_assigned",
            ticketId: unmatched.ticketId,
            unmatchedTextId,
            logged: true,
          };
        case "not_found":
          return { status: "rejected", reason: "unmatched_text", ticketId: null, logged: true };
      }
    }
    if (unmatched.outcome === "assigned" && unmatched.ticketId) return null;
    return { status: "rejected", reason: "unmatched_text", ticketId: null, unmatchedTextId };
  }

  /**
   * Post Kyle's Relay reply on a Ticket and deliver it. The post commits
   * with the reply's log row (`postRelayReplyMessage`), so a retried webhook
   * never posts twice and an interrupted one leaves nothing; delivery after
   * that is logged on failure, never thrown, because the reply is already
   * saved. Returns null if this reply was already logged.
   */
  async function postRelayReply(
    ticket: DeskTicket,
    author: DeskAuthor,
    body: string,
    claim: RelayReplyClaim,
  ): Promise<string | null> {
    const messageId = await store.postRelayReplyMessage({
      claim,
      ticketId: ticket.id,
      authorId: author.id,
      body,
      at: nowIso(),
    });
    if (!messageId) return null;
    await deliverKyleReply(ticket, author, body);
    return messageId;
  }

  /**
   * `#new`: split the latest Business-number text that joined `from` (any
   * Channel) into its own Text Ticket. The split, Kyle's reply on the new
   * Ticket (if he wrote one) and the reply's log row commit together, so it
   * happens once and an interrupted request leaves nothing. Delivery after
   * that is logged on failure, never thrown. The new Ticket's triage runs
   * after the response and before Kyle's alert about it, so the alert
   * carries its flags.
   */
  async function splitLatestText(
    from: DeskTicket,
    author: DeskAuthor,
    body: string,
    claim: RelayReplyClaim,
  ): Promise<RoutedReply> {
    const latest = await store.findLatestJoinedText(from.id);
    if (!latest) return { status: "rejected", reason: "nothing_to_split", ticketId: from.id };

    const split = await store.splitText({
      claim,
      messageId: latest.messageId,
      fromTicketId: from.id,
      title: textTicketTitle(latest.body),
      reply: body ? { authorId: author.id, body } : null,
      at: nowIso(),
    });
    if (!split) return { status: "rejected", reason: "nothing_to_split", ticketId: from.id };
    // The split returns its new Ticket: no read after the commit. Its
    // follow-up is claimed here; if this request dies before finishing it, a
    // retry of this `#new` resumes it (receiveRelayReply).
    const { ticket } = split;
    const followUp = await store.claimTicketFollowUp(ticket.id);
    const replySettled = followUp ? await deliverFollowUpReply(ticket, followUp, { author, body }) : true;

    return {
      status: "split",
      ticket,
      from,
      messageId: split.replyMessageId,
      followUp: followUp ? () => finishFollowUp(ticket, followUp, undefined, replySettled) : async () => {},
    };
  }

  /**
   * Whether a send attempt that started at `at` may still be running: a
   * confirmed send's reservation lasts this long, far longer than the
   * Twilio call.
   */
  function withinReservation(at: string): boolean {
    return clock.now().getTime() - new Date(at).getTime() < CLIENT_TEXT_RESERVATION_MS;
  }

  /**
   * Text Kyle's answer to a held conversation's client (a plain reply to
   * its alert, or `#H7 …`; also for answering again once it is answered).
   * No Ticket is made and there is no email fallback. The send is guarded
   * like a Ticket text: `authorizeHeldAnswer` (the number that last texted
   * in the conversation is still the client's, texting on, not opted out),
   * then `confirmClientText` right before the gateway call. Only once the
   * send is confirmed, or its outcome is unknown, is the answer recorded
   * with the reply's log row (`answerHeldConversation`), marking the
   * conversation answered (unless the client texted again meanwhile: then
   * it stays held for Kyle). Otherwise nothing is sent, the conversation
   * stays as it was, and the reply is rejected (`held_not_sendable`) with a
   * notice naming the client and the reason (and `#ok H7` while it is
   * held). An approve or ignore that lands before the re-check stops the
   * send, and the reply goes where the new state says. An unknown outcome
   * is never resent: it counts as answered and Kyle is told to check. The
   * authorization is keyed by the reply's MessageSid, so a retry after an
   * earlier attempt died picks up where it stopped instead of sending
   * again. A duplicate delivery that finds the attempt still fresh (inside
   * the send reservation) settles nothing and throws, so Twilio retries it
   * later; only a stale `sending` counts as uncertain.
   */
  async function answerHeldConversation(
    conversation: HeldConversation,
    body: string,
    claim: RelayReplyClaim,
  ): Promise<RoutedReply> {
    const heldConversationId = conversation.id;
    if (!body) return { status: "rejected", reason: "empty", ticketId: null, heldConversationId };
    const notSent = (refusal: HeldAnswerRefusal, settlesOutboundId?: string): RoutedReply => ({
      status: "rejected",
      reason: "held_not_sendable",
      ticketId: null,
      heldConversationId,
      notice: formatHeldAnswerNotSentNotice(conversation, refusal),
      ...(settlesOutboundId ? { settlesOutboundId } : {}),
    });

    const authorization: HeldAnswerAuthorization = await store.authorizeHeldAnswer({
      heldConversationId,
      organizationId: conversation.organizationId,
      providerMessageId: claim.providerMessageId,
      replyText: claim.body,
      body,
      at: nowIso(),
    });
    // Approved or ignored since routing read it: reply as its new state says.
    const replyAsSettled = async (): Promise<RoutedReply> => {
      const settled = await store.getHeldConversation(heldConversationId);
      if (settled?.state === "approved" || settled?.state === "ignored") {
        return replyToHeldConversation(settled, body, false, claim);
      }
      return { status: "rejected", reason: "unknown_held", ticketId: null };
    };
    let outboundId: string;
    let uncertain = false;
    let confirm = true;
    switch (authorization.status) {
      case "authorized":
        outboundId = authorization.outboundId;
        break;
      case "resumed":
        outboundId = authorization.outboundId;
        switch (authorization.outcome) {
          case "revoked":
          case "not_sent": {
            // Nothing reached the client. Settled since: reply as its state says.
            const now = await store.getHeldConversation(heldConversationId);
            if (now?.state === "approved" || now?.state === "ignored") {
              return replyToHeldConversation(now, body, false, claim);
            }
            return notSent("not_sent");
          }
          case "authorized":
            // Another delivery of this reply may still be about to send it:
            // that request settles it. Fail so Twilio retries later.
            if (withinReservation(authorization.authorizedAt)) throw new HeldAnswerInProgressError();
            break;
          case "sending":
            if (withinReservation(authorization.sendingAt ?? authorization.authorizedAt)) {
              throw new HeldAnswerInProgressError();
            }
            // An earlier attempt died mid-send: it may have arrived.
            uncertain = true;
            confirm = false;
            break;
          case "sent":
            confirm = false;
            break;
        }
        break;
      case "settled":
        return replyAsSettled();
      case "other_conversation":
        // An overlapping delivery of this reply sent it on another
        // conversation: finish it there. Never logged, never texted to Kyle.
        if (authorization.heldConversationId === heldConversationId) throw new HeldAnswerInProgressError();
        return resumeHeldAnswer(authorization.heldConversationId, claim);
      case "duplicate":
        return { status: "duplicate" };
      case "opted_out":
      case "texting_off":
        return notSent(authorization.status);
      default:
        return notSent("number_changed");
    }

    if (confirm) {
      let confirmation: ClientTextConfirmation;
      try {
        confirmation = await store.confirmClientText({
          outboundId,
          organizationId: conversation.organizationId,
        });
      } catch (error) {
        // This attempt owns the send and failed before the gateway call:
        // give it back (marked released, still bound to this conversation)
        // so Twilio's immediate retry re-authorizes it here.
        await store
          .releaseHeldAnswer(outboundId)
          .catch(logFailure(`answer to ${heldLabel(conversation.number)} release failed`));
        throw error;
      }
      switch (confirmation.status) {
        case "confirmed":
          break;
        case "already_started":
          // Another delivery of this reply confirmed it first: theirs to settle.
          throw new HeldAnswerInProgressError();
        case "revoked":
          return replyAsSettled();
        case "opted_out":
        case "texting_off":
          return notSent(confirmation.status);
        default:
          return notSent("number_changed");
      }
      let providerMessageId: string | null = null;
      try {
        // The raw gateway: the re-check above checked the opt-out and
        // texting switch under the number's lock.
        ({ providerMessageId } = await ports.sms.send({ to: confirmation.to, body }));
      } catch (error) {
        if (providerOutcomeUncertain(error)) {
          // It may be on the client's phone: the row stays `sending`, and
          // it is never sent again.
          logFailure(`answer to ${heldLabel(conversation.number)} outcome unknown`)(error);
          uncertain = true;
        } else {
          logFailure(`answer to ${heldLabel(conversation.number)} refused`)(error);
        }
      }
      if (!uncertain) {
        await store
          .recordClientTextResult(outboundId, providerMessageId)
          .catch(logFailure("client text result record failed"));
        // A definite refusal: the log row marks the send not sent in its
        // own transaction too, so a failed save above can't leave it
        // `sending` (and the rejection fenced off).
        if (!providerMessageId) return notSent("not_sent", outboundId);
      }
    }

    // For an approval that landed while the answer was in flight: the
    // answer is posted on its Ticket as Kyle's. With no profile it isn't;
    // a failed lookup makes an approved conversation's write throw, so the
    // retry posts it from the stored send result (never texting again).
    let authorId: string | null = null;
    let authorLookupFailed = false;
    try {
      authorId = (await store.findAdminAuthor())?.id ?? null;
    } catch (error) {
      authorLookupFailed = true;
      logFailure("admin author lookup failed")(error);
    }
    const state = await store.answerHeldConversation({
      claim,
      heldConversationId,
      body,
      outboundId,
      authorId,
      authorLookupFailed,
      at: nowIso(),
    });
    if (!state) return { status: "duplicate" };
    if (uncertain) await noticeToKyle(formatHeldAnswerUncertainNotice(conversation));
    // No read after the commit: a failed read would turn this into an error
    // after the answer went out.
    return { status: "answered", conversation: { ...conversation, state }, uncertain };
  }

  /**
   * A retried Relay reply whose answer send was already authorized: finish
   * that answer on its own conversation, whatever Kyle's latest alert is
   * now. The send's row says how far it got, so nothing is sent twice.
   */
  async function resumeHeldAnswer(heldConversationId: string, claim: RelayReplyClaim): Promise<RoutedReply> {
    const conversation = await store.getHeldConversation(heldConversationId);
    if (!conversation) return { status: "rejected", reason: "unknown_held", ticketId: null };
    const route = parseRelayReply(claim.body);
    const body = route.kind === "held" || route.kind === "latest" ? route.body : claim.body.trim();
    return answerHeldConversation(conversation, body, claim);
  }

  type ApproveHeldResult =
    | {
        status: "approved";
        ticket: DeskTicket;
        messageId: string | null;
        /** Triage, Kyle's alert (SMS only) and the Notion task; run it after the response. */
        followUp: () => Promise<void>;
      }
    | {
        status: "already_approved";
        ticket: DeskTicket;
        /** Resumes the approval's unfinished follow-up; run it after the response. */
        followUp: (() => Promise<void>) | null;
      }
    | { status: "duplicate" | "not_found" | "answered" | "ignored" };

  /**
   * Approve a held conversation into one Text Ticket (ADR-0003). The Ticket,
   * its messages, Kyle's words (posted as his public reply), the approval's
   * log row and its follow-up commit together (`approveHeldConversation`),
   * so it happens once and an interrupted request leaves nothing. The
   * client then gets Kyle's words through the guarded client-text path
   * with its email fallback, or `TEXT_ACKNOWLEDGEMENT` when he wrote none,
   * by SMS only (never emailed), at most once. Triage, Kyle's numbered alert (only with a Relay `claim`:
   * an admin approval, `claim` null, owes none) and the Notion task run in
   * the follow-up, after the response. `settledBy`: the approving admin,
   * for the admin record (null by SMS).
   */
  async function approveHeldConversation(input: {
    heldConversationId: string;
    author: DeskAuthor;
    words: string;
    claim: RelayReplyClaim | null;
    settledBy: string | null;
  }): Promise<ApproveHeldResult> {
    const { author, words } = input;
    const titles: Record<string, string> = {};
    for (const held of await store.listHeldTexts(input.heldConversationId)) {
      titles[held.id] = textTicketTitle(held.body);
    }
    const approved = await store.approveHeldConversation({
      heldConversationId: input.heldConversationId,
      claim: input.claim,
      settledBy: input.settledBy,
      titles,
      reply: words ? { authorId: author.id, body: words } : null,
      at: nowIso(),
    });
    if (approved.status === "already_approved") {
      return { ...approved, followUp: await resumeFollowUp(approved.ticket.id) };
    }
    if (approved.status !== "approved") return approved;
    // The approval returns its new Ticket: no read after the commit. Its
    // follow-up is claimed here; if this request dies before finishing it,
    // a retry (or the daily sweep) resumes it.
    const { ticket } = approved;
    const followUp = await store.claimTicketFollowUp(ticket.id);
    const replySettled = followUp
      ? await deliverFollowUpReply(ticket, followUp, { author, body: words || TEXT_ACKNOWLEDGEMENT })
      : true;
    return {
      status: "approved",
      ticket,
      messageId: approved.replyMessageId,
      followUp: followUp ? () => finishFollowUp(ticket, followUp, undefined, replySettled) : async () => {},
    };
  }

  /**
   * `#ok` (Kyle's latest alert) or `#ok H7` (that held conversation, which
   * needs a held-text alert about it in the window): approve it.
   */
  async function approveHeldByRelay(
    heldConversationId: string,
    words: string,
    claim: RelayReplyClaim,
  ): Promise<RoutedReply> {
    const author = await store.findAdminAuthor();
    if (!author) {
      return { status: "rejected", reason: "no_admin_profile", ticketId: null, heldConversationId };
    }
    const approved = await approveHeldConversation({
      heldConversationId,
      author,
      words,
      claim,
      settledBy: null,
    });
    switch (approved.status) {
      case "approved":
        return { ...approved, heldConversationId };
      case "already_approved":
        // A second `#ok`: nothing new; finish what the first left undone.
        return {
          status: "approved",
          ticket: approved.ticket,
          heldConversationId,
          messageId: null,
          followUp: approved.followUp ?? (async () => {}),
        };
      case "duplicate":
        return { status: "duplicate" };
      case "answered":
        return { status: "rejected", reason: "held_answered", ticketId: null, heldConversationId };
      case "ignored":
        return { status: "rejected", reason: "held_ignored", ticketId: null, heldConversationId };
      case "not_found":
        return { status: "rejected", reason: "unknown_held", ticketId: null };
    }
  }

  /** Route one of Kyle's texts to a Ticket and deliver it (ADR-0002). */
  async function routeRelayReply(claim: RelayReplyClaim): Promise<RoutedReply> {
    const text = claim.body;
    const route = parseRelayReply(text);
    const since = new Date(clock.now().getTime() - RELAY_REPLY_WINDOW_MS).toISOString();

    // `#ok H7` names its held conversation, so it skips the pending-alert
    // guard, but needs a held-text alert about it in the window.
    if (route.kind === "approve" && route.heldNumber !== null) {
      const conversation = await store.findHeldConversationByNumber(route.heldNumber);
      if (!conversation) return { status: "rejected", reason: "unknown_held", ticketId: null };
      const alert = await store.findLatestRelayAlert({ since, heldConversationId: conversation.id });
      if (!alert) {
        return { status: "rejected", reason: "no_recent_alert", ticketId: null, heldConversationId: conversation.id };
      }
      return approveHeldByRelay(conversation.id, route.body, claim);
    }

    // `#H7 …` names its held conversation, so it skips the pending-alert
    // guard, but needs an alert about that conversation in the window.
    if (route.kind === "held") {
      const conversation = await store.findHeldConversationByNumber(route.heldNumber);
      if (!conversation) return { status: "rejected", reason: "unknown_held", ticketId: null };
      const heldConversationId = conversation.id;
      const alert = await store.findLatestRelayAlert({ since, heldConversationId });
      if (!alert) return { status: "rejected", reason: "no_recent_alert", ticketId: null, heldConversationId };
      return replyToHeldConversation(conversation, route.body, route.ignore, claim);
    }

    let ticket: DeskTicket | null;
    if (route.kind === "number") {
      ticket = await store.findTicketByNumber(route.number);
      if (!ticket) return { status: "rejected", reason: "unknown_ticket", ticketId: null };
      const alert = await store.findLatestRelayAlert({ since, ticketId: ticket.id });
      if (!alert) return { status: "rejected", reason: "no_recent_alert", ticketId: ticket.id };
    } else {
      // Any alert in the window whose send was never confirmed (the latest or
      // an earlier one) may be on Kyle's phone, and this reply could answer
      // it: don't guess. A numbered reply names its Ticket, so it still works.
      if (await store.hasPendingRelayAlert({ since })) {
        return { status: "rejected", reason: "unconfirmed_alert", ticketId: null };
      }
      const alert = await store.findLatestRelayAlert({ since });
      if (!alert) return { status: "rejected", reason: "no_recent_alert", ticketId: null };
      if (alert.heldConversationId && route.kind === "approve") {
        return approveHeldByRelay(alert.heldConversationId, route.body, claim);
      }
      if (route.kind === "approve") {
        return { status: "rejected", reason: "not_held_alert", ticketId: alert.ticketId };
      }
      if (alert.heldConversationId) {
        const heldConversationId = alert.heldConversationId;
        // A held text has no Ticket: nothing to split.
        if (route.kind === "new") {
          return { status: "rejected", reason: "nothing_to_split", ticketId: null, heldConversationId };
        }
        const conversation = await store.getHeldConversation(heldConversationId);
        if (!conversation) return { status: "rejected", reason: "unknown_held", ticketId: null };
        return replyToHeldConversation(conversation, route.body, isIgnoreReply(route.body), claim);
      }
      let ticketId = alert.ticketId;
      if (ticketId === null) {
        const unmatched = alert.unmatchedTextId
          ? await store.getUnmatchedText(alert.unmatchedTextId)
          : null;
        if (!unmatched) return { status: "rejected", reason: "unmatched_text", ticketId: null };
        const answered = await answerUnmatchedAlert(unmatched, claim);
        if (answered) return answered;
        ticketId = unmatched.ticketId as string;
      }
      ticket = await store.getTicket(ticketId);
      if (!ticket) return { status: "rejected", reason: "unknown_ticket", ticketId: null };
    }

    if (route.kind === "new") {
      const author = await store.findAdminAuthor();
      if (!author) return { status: "rejected", reason: "no_admin_profile", ticketId: ticket.id };
      return splitLatestText(ticket, author, route.body, claim);
    }
    return relayToTicket(ticket, route.body, claim);
  }

  /** Post Kyle's reply on `ticket` and deliver it on the Ticket's Channel. */
  async function relayToTicket(ticket: DeskTicket, body: string, claim: RelayReplyClaim): Promise<RoutedReply> {
    if (!body) return { status: "rejected", reason: "empty", ticketId: ticket.id };
    const author = await store.findAdminAuthor();
    if (!author) return { status: "rejected", reason: "no_admin_profile", ticketId: ticket.id };
    const messageId = await postRelayReply(ticket, author, body, claim);
    if (!messageId) return { status: "duplicate" };
    return { status: "relayed", ticket, messageId };
  }

  /**
   * A reply (other than `#ok` or `#new`) about a held conversation: its
   * latest alert's, or the one `#H7` names. IGNORE ignores it while it is
   * held. Otherwise the conversation's state decides: held or answered,
   * Kyle's words answer the client; approved, they go to its Ticket like a
   * reply to an assigned Unmatched text; ignored, nothing is sent and Kyle
   * gets a notice.
   */
  async function replyToHeldConversation(
    conversation: HeldConversation,
    body: string,
    ignore: boolean,
    claim: RelayReplyClaim,
  ): Promise<RoutedReply> {
    const heldConversationId = conversation.id;
    if (ignore) return ignoreHeldByRelay(conversation, claim);
    switch (conversation.state) {
      case "held":
      case "answered":
        return answerHeldConversation(conversation, body, claim);
      case "approved": {
        const ticket = conversation.ticketId ? await store.getTicket(conversation.ticketId) : null;
        if (!ticket) return { status: "rejected", reason: "unknown_ticket", ticketId: null, heldConversationId };
        return relayToTicket(ticket, body, claim);
      }
      case "ignored":
        return {
          status: "rejected",
          reason: "held_ignored",
          ticketId: null,
          heldConversationId,
          notice: formatHeldIgnoredNotice(conversation),
        };
    }
  }

  /**
   * IGNORE or `#H7 IGNORE`: one transaction keyed by the reply's MessageSid,
   * checked first, so a retried IGNORE now routed to a newer alert changes
   * nothing. An approved or answered conversation is left as it is.
   */
  async function ignoreHeldByRelay(conversation: HeldConversation, claim: RelayReplyClaim): Promise<RoutedReply> {
    const heldConversationId = conversation.id;
    const ignored = await store.ignoreHeldConversation({
      heldConversationId,
      claim,
      settledBy: null,
      at: nowIso(),
    });
    switch (ignored) {
      case "duplicate":
        return { status: "duplicate" };
      case "ignored":
        return { status: "ignored", heldConversationId };
      case "approved":
      case "answered":
        return {
          status: "rejected",
          reason: "held_settled",
          ticketId: conversation.ticketId,
          heldConversationId,
          logged: true,
          notice: formatHeldNotIgnoredNotice(conversation, ignored),
        };
      case "not_found":
        return { status: "rejected", reason: "unknown_held", ticketId: null, logged: true };
    }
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
      body: formatUnmatchedAlert(unmatched.fromNumber, unmatched.body),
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
   * text joins a Ticket or is held for Kyle; any other becomes an Unmatched
   * text. Each write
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

      const receivedAt = nowIso();
      const latest = await store.findLatestTicket(contact.organizationId);
      const routed =
        latest && textJoinsTicket(latest, clock.now())
          ? await joinClientText(input, contact, latest, receivedAt)
          : await holdClientText(input, contact, receivedAt);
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
   * An Unmatched text that is no longer pending. If it was assigned and
   * that assignment's follow-up is unfinished (its request died after the
   * commit), the result carries a follow-up that resumes it.
   */
  async function resolvedAlready(
    unmatched: UnmatchedText,
  ): Promise<Extract<AssignUnmatchedTextResult, { status: "already_resolved" }>> {
    const outcome = unmatched.outcome as Exclude<UnmatchedTextOutcome, "pending">;
    const followUp =
      outcome === "assigned" && unmatched.ticketId ? await resumeFollowUp(unmatched.ticketId) : null;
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
     * A text from a saved client number to the Business number. It joins the
     * client's latest Ticket if that changed in the last 3 days (reopening it
     * if needed); otherwise it is a Held text (ADR-0003): nothing goes to
     * the client and Kyle gets a held-text alert. A number not saved to any
     * client becomes an
     * Unmatched text and Kyle gets an "[unknown]" Relay alert.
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
     * Kyle texted the Business number from his personal phone. A plain reply
     * goes to the Ticket in his latest Relay alert, `#12 …` to Ticket 12, and
     * `#new …` splits the client's latest text into a new Ticket, and `#ok`
     * (or `#ok H7`) approves a held conversation into a Text Ticket. It is
     * accepted only if it answers an alert from the last 7 days; every
     * reply, delivered or not, is logged with its provider message ID.
     */
    async receiveRelayReply(input: RelayReplyInput): Promise<RelayReplyResult> {
      // A carrier keyword must never reach a client as Kyle's reply.
      const keyword = carrierKeyword(input.body);
      if (keyword && config.kylePersonalPhone) {
        const handled = await handleCarrierKeyword(
          {
            from: config.kylePersonalPhone,
            body: input.body,
            providerMessageId: input.providerMessageId,
            mediaCount: 0,
          },
          keyword,
        );
        return handled.status === "carrier_keyword" ? handled : { status: "duplicate" };
      }

      // Already logged: a retried webhook. If it was a `#new` whose
      // follow-up an earlier attempt didn't finish (it died after the
      // commit), resume what is left, sending nothing twice.
      const logged = await store.findRelayReply(input.providerMessageId);
      if (logged) {
        const makesTicket = logged.outcome === "split" || logged.outcome === "approved";
        const followUp = makesTicket && logged.ticketId ? await resumeFollowUp(logged.ticketId) : null;
        return followUp ? { status: "duplicate", followUp } : { status: "duplicate" };
      }

      // Routing only reads, except IGNORE, whose dismissal and log row are
      // one transaction that checks the MessageSid first. The log row is
      // written only together with the outcome: with the message, split or
      // dismissal it caused, or as one insert for a rejected reply. So an
      // interrupted request leaves no claim behind and the provider's retry
      // does the work, while a retry after a commit finds the row.
      const claim: RelayReplyClaim = {
        providerMessageId: input.providerMessageId,
        body: input.body,
        receivedAt: nowIso(),
      };
      // Not logged, but an answer to a held conversation was already
      // authorized for this reply: an earlier attempt died after (or
      // during) its send. Resume against that conversation, never routing
      // again: a newer alert could send Kyle's words to another client.
      const earlierAnswer = await store.findHeldAnswerSend(input.providerMessageId);
      const routed = earlierAnswer
        ? await resumeHeldAnswer(earlierAnswer.heldConversationId, claim)
        : await routeRelayReply(claim);

      if (routed.status === "duplicate") return routed;

      if (routed.status === "rejected") {
        const recorded =
          routed.logged ||
          (await store.recordRelayReply(
            claim,
            {
              outcome: "rejected",
              reason: routed.reason,
              ticketId: routed.ticketId,
              messageId: null,
              ...(routed.unmatchedTextId ? { unmatchedTextId: routed.unmatchedTextId } : {}),
              ...(routed.heldConversationId ? { heldConversationId: routed.heldConversationId } : {}),
            },
            routed.settlesOutboundId ? { outboundId: routed.settlesOutboundId } : undefined,
          ));
        if (!recorded) return { status: "duplicate" };
        console.warn(`[ticket-desk] Relay reply rejected: ${routed.reason}`);
        await noticeToKyle(routed.notice ?? relayRejectionNotices[routed.reason]);
        return { status: "rejected", reason: routed.reason };
      }

      return routed;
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
     * per number. A welcome that wasn't sent (texting off, a failure) is not
     * counted, so a later save or Kyle's resend can send it.
     */
    async welcomeContactNumber(phoneE164: string): Promise<WelcomeTextResult> {
      if (await store.isTextOptedOut(phoneE164)) return { status: "opted_out" };
      const claimed = await store.claimWelcomeText(phoneE164, nowIso());
      if (!claimed) return { status: "already_sent" };

      const result = await sendText({ to: phoneE164, body: WELCOME_TEXT });
      // An uncertain send may have arrived: it keeps its claim, never resent.
      if (result.status !== "sent" && !(result.status === "not_sent" && result.uncertain)) {
        await store
          .releaseWelcomeText(phoneE164)
          .catch(logFailure("welcome text release failed"));
      }
      return result;
    },

    /** Kyle resends the welcome text from the admin. Opted-out numbers get nothing. */
    async resendWelcomeText(phoneE164: string): Promise<SendTextResult> {
      const result = await sendText({ to: phoneE164, body: WELCOME_TEXT });
      if (result.status === "sent" || (result.status === "not_sent" && result.uncertain)) {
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
     * contact (so the next text matches automatically) and a Text Ticket
     * opens from it. Other pending texts from the same number join that
     * Ticket. No acknowledgement or Relay alert: Kyle acted himself.
     */
    async assignUnmatchedText(input: AssignUnmatchedTextInput): Promise<AssignUnmatchedTextResult> {
      const unmatched = await store.getUnmatchedText(input.unmatchedTextId);
      if (!unmatched) return { status: "not_found" };
      if (unmatched.outcome !== "pending") return resolvedAlready(unmatched);

      // Every pending text from the number joins; the oldest opens the Ticket.
      const pending = await store.listPendingUnmatchedTexts(unmatched.fromNumber);
      const titles: Record<string, string> = {};
      for (const text of [unmatched, ...pending]) titles[text.id] = textTicketTitle(text.body);

      // One transaction: the number, the Ticket, the texts and their links.
      const assigned = await store.assignUnmatchedTexts({
        unmatchedTextId: unmatched.id,
        organizationId: input.organization.id,
        contactName: input.contactName,
        titles,
        at: nowIso(),
      });
      if (assigned.status === "already_resolved") {
        // Assigned by someone else a moment ago: resume its follow-up if owed.
        const current = await store.getUnmatchedText(unmatched.id);
        return current && current.outcome !== "pending"
          ? resolvedAlready(current)
          : assigned;
      }
      if (assigned.status !== "assigned") return assigned;

      // The assignment returns its new Ticket: no read after the commit. Its
      // follow-up (triage, the Notion task, the welcome text if the number
      // was newly saved) is claimed here; if this request dies before
      // finishing it, assigning again resumes it.
      const { ticket } = assigned;
      const followUp = await store.claimTicketFollowUp(ticket.id);
      return {
        status: "assigned",
        ticket,
        followUp: followUp
          ? () => finishFollowUp(ticket, followUp, input.organization.billingType)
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
     * Kyle approved a held conversation from the admin (#181): one Text
     * Ticket opens from all its texts, like `#ok`, and the client gets the
     * bare `TEXT_ACKNOWLEDGEMENT`. Triage and the Notion task run in the
     * `approval` follow-up after the response, with no numbered Relay alert:
     * Kyle acted himself. Approving again opens no second Ticket; an
     * answered or ignored conversation is left as it is.
     */
    async approveHeldText(input: ApproveHeldTextInput): Promise<ApproveHeldTextResult> {
      const approved = await approveHeldConversation({
        heldConversationId: input.heldConversationId,
        author: input.admin,
        words: "",
        claim: null,
        settledBy: input.admin.id,
      });
      switch (approved.status) {
        case "approved":
          return { status: "approved", ticket: approved.ticket, followUp: approved.followUp };
        case "already_approved":
          return approved;
        case "answered":
        case "ignored":
          return { status: "already_settled", state: approved.status };
        case "not_found":
        // A duplicate needs a Relay claim; an admin approval has none.
        case "duplicate":
          return { status: "not_found" };
      }
    },

    /**
     * Kyle ignored a held conversation from the admin (#181): nothing is
     * sent to anyone, and there is no Relay reply to log. Ignoring one
     * already ignored is harmless; an approved or answered one is left as
     * it is.
     */
    async ignoreHeldText(input: IgnoreHeldTextInput): Promise<IgnoreHeldTextResult> {
      const ignored = await store.ignoreHeldConversation({
        heldConversationId: input.heldConversationId,
        claim: null,
        settledBy: input.settledBy,
        at: nowIso(),
      });
      switch (ignored) {
        case "ignored":
          return { status: "ignored" };
        case "approved":
        case "answered":
          return { status: "already_settled", state: ignored };
        case "not_found":
        case "duplicate":
          return { status: "not_found" };
      }
    },

    /** Kyle replied (admin screen or email), publicly or as an internal note. */
    recordKyleReply(input: KyleReplyInput): Promise<ReplyResult> {
      return postReply(input, input.visibility, false);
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

      return { status: "changed", from: ticket.status, to: next };
    },

    /**
     * The daily sweep: finish follow-ups (`#new` splits, assignments) made in
     * the last 7 days that are not done and that nobody holds (their request
     * died, or the Notion task or welcome text failed). A split's reply is
     * still delivered at most once. With a `deadline` (epoch ms, by the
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
     * The daily backstop for Kyle's held answers: Twilio's retries of a
     * Relay reply all land within seconds, so an answer whose every
     * delivery died mid-way is left with no log row. Past the send
     * reservation, with no log row for its reply: one never sent
     * (`authorized` or `released`, now revoked; `revoked`; `not_sent`) is
     * logged rejected and Kyle gets the not-sent notice; one cut off
     * mid-send is recorded as an uncertain answer (answered, unless the
     * client texted again) and Kyle gets the uncertain notice; one `sent`
     * is recorded as answered the same way, telling no one. Nothing is ever
     * resent. Never throws.
     */
    async settleStaleHeldAnswers(): Promise<{ settled: number; errors: number }> {
      const result = { settled: 0, errors: 0 };
      const before = new Date(clock.now().getTime() - CLIENT_TEXT_RESERVATION_MS).toISOString();
      let outboundIds: string[];
      try {
        outboundIds = await store.listStaleHeldAnswers(before);
      } catch (error) {
        logFailure("held answer backstop failed")(error);
        return { settled: 0, errors: 1 };
      }
      if (outboundIds.length === 0) return result;
      const author = await store.findAdminAuthor().catch(() => null);
      for (const outboundId of outboundIds) {
        try {
          const settled = await store.settleStaleHeldAnswer({
            outboundId,
            before,
            authorId: author?.id ?? null,
            at: nowIso(),
          });
          if (settled.status === "skipped") continue;
          result.settled += 1;
          // It went out; only its log row was lost: nothing to tell Kyle.
          if (settled.status === "answered") continue;
          const conversation = await store.getHeldConversation(settled.heldConversationId);
          if (!conversation) continue;
          await noticeToKyle(
            settled.status === "uncertain"
              ? formatHeldAnswerUncertainNotice(conversation)
              : formatHeldAnswerNotSentNotice({ ...conversation, state: settled.state }, "not_sent"),
          );
        } catch (error) {
          result.errors += 1;
          logFailure("held answer backstop failed")(error);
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
