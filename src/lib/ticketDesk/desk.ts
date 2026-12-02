/**
 * The ticket desk: the one module every Ticket event goes through. It owns
 * the Ticket state and notification rules; routes authenticate, validate
 * input and hand the event here. It depends only on its ports, so tests
 * drive it with the in-memory fakes in `testing.ts`.
 */
import { ticketStatusLabels } from "@/lib/crm";
import {
  LEGAL_CONTACT_EMAIL,
  LEGAL_ENTITY_NAME,
  SMS_BUSINESS_NUMBER,
} from "@/data/contact";
import type {
  DeskEmail,
  DeskPorts,
  DeskTicket,
  RelayReplyRejection,
  SmsGateway,
  TextContact,
  TicketStore,
  TriageEmailSummary,
  UnmatchedText,
  UnmatchedTextOutcome,
} from "@/lib/ticketDesk/ports";
import {
  carrierKeyword,
  type CarrierKeyword,
  formatRelayAlert,
  formatUnmatchedAlert,
  isIgnoreReply,
  messagesClient,
  newTicketAlertText,
  parseRelayReply,
  RELAY_REPLY_WINDOW_MS,
  relayTriageFlags,
  sendsRelayAlert,
  statusAfterReply,
  textBodyWithMedia,
  textJoinsTicket,
  textTicketTitle,
} from "@/lib/ticketDesk/rules";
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
  | { status: "posted"; messageId: string }
  | { status: "duplicate"; messageId: string }
  | { status: "not_found" };

export interface SetTicketStateInput {
  ticketId: string;
  /** Unvalidated; anything but the three Ticket states is rejected. */
  status: unknown;
  /** Who changed it; null for a change that came from Notion. */
  actorId: string | null;
}

export type SetTicketStateResult =
  | { status: "changed"; from: TicketStatus; to: TicketStatus }
  | { status: "unchanged" }
  | { status: "invalid" }
  | { status: "not_found" }
  | { status: "conflict" };

/*
 * Every text a client can get from the Business number. Each names the
 * brand, because carriers check the campaign's sample messages against
 * what is sent. Kyle's own replies on a Text Ticket are sent as he wrote
 * them.
 */

/** Sent once, when a client's text opens a new Ticket. */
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

/**
 * A text the desk tried to send. `not_sent` covers a disabled gateway (no
 * A2P approval yet) and a failed send; the failure is logged. `texting_off`
 * means the number is saved with texting turned off in Client setup.
 */
export type SendTextResult =
  | { status: "sent" }
  | { status: "opted_out" }
  | { status: "texting_off" }
  | { status: "not_sent" };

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
  | { status: "opened"; ticket: DeskTicket; followUp: () => Promise<void> }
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
  /** IGNORE answering an "[unknown]" alert: the Unmatched text is dismissed. */
  | { status: "ignored"; unmatchedTextId: string }
  | { status: "rejected"; reason: RelayReplyRejection }
  /** STOP, START or HELP from Kyle's phone: handled as a keyword, never relayed. */
  | { status: "carrier_keyword"; keyword: CarrierKeyword }
  | { status: "duplicate" };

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
};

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
  | { status: "already_resolved"; outcome: Exclude<UnmatchedTextOutcome, "pending"> }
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

export type TicketDesk = ReturnType<typeof createTicketDesk>;

function logFailure(what: string) {
  return (error: unknown) => {
    console.error(`[ticket-desk] ${what}:`, error);
  };
}

/**
 * Notion failures are logged without content: only the error's name and any
 * HTTP status or API code, never a message that could echo Ticket text.
 */
function logNotionFailure(what: string) {
  return (error: unknown) => {
    const detail: Record<string, unknown> = {
      name: error instanceof Error ? error.name : typeof error,
    };
    if (error && typeof error === "object") {
      const { status, code } = error as { status?: unknown; code?: unknown };
      if (typeof status === "number") detail.status = status;
      if (typeof code === "string") detail.code = code;
    }
    console.error(`[ticket-desk] Notion ${what} failed:`, detail);
  };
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
      return { status: "not_sent" };
    }
  }

  /**
   * STOP, START and HELP from any number. STOP-type and START-type keywords
   * are recorded as consent events (`sms_consents`); HELP records nothing.
   * The desk sends no reply: Twilio's Messaging Service answers all three
   * (see TEXT_STOP_REPLY). Retries are claimed like any inbound text, so a
   * keyword is recorded once.
   */
  async function handleCarrierKeyword(
    input: ClientTextInput,
    keyword: CarrierKeyword,
  ): Promise<ClientTextResult> {
    const receivedAt = nowIso();
    const claimed = await store.claimInboundText({
      providerMessageId: input.providerMessageId,
      fromNumber: input.from,
      receivedAt,
    });
    if (!claimed) return { status: "duplicate" };

    try {
      if (keyword !== "help") {
        await store.recordTextKeywordConsent({
          phoneE164: input.from,
          consent: keyword === "start",
          keyword: input.body.trim().toUpperCase(),
          occurredAt: receivedAt,
        });
      }
      return { status: "carrier_keyword", keyword };
    } catch (error) {
      await store
        .releaseInboundText(input.providerMessageId)
        .catch(logFailure("inbound text release failed"));
      throw error;
    }
  }

  /** Mail failures are logged; they never undo the event that caused them. */
  async function send(email: DeskEmail) {
    await mailer.send(email).catch(logFailure(`${email.kind} email failed`));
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
    try {
      const analysis = await triage.analyze({ ticket, billingType, attachmentNames });
      if (!analysis) return null;
      const result = analysis.triage;

      const appliedPriority = resolveTriagedPriority(ticket.priority, result.suggested_priority);
      const appliedCategory = resolveTriagedCategory(
        ticket.category,
        result.suggested_category,
        result.category_confidence,
      );

      // The note and alert must not claim a priority that was never saved.
      const saved = await store.updateTicket(ticket.id, {
        priority: appliedPriority,
        category: appliedCategory,
        aiTriagedAt: nowIso(),
      });
      if (!saved) return null;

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

      return {
        summary: result.summary,
        appliedPriority,
        appliedCategory,
        missingInfo: result.missing_info,
        clarifyingQuestions: result.clarifying_questions,
        workScope: result.work_scope,
        billingAssessment: assessBillability(billingType, result.work_scope),
        likelyOutOfScope: analysis.hasScope ? result.likely_out_of_scope : null,
      };
    } catch (error) {
      logFailure("triage failed")(error);
      return null;
    }
  }

  /**
   * Kyle's reply (or the Done notice) on a Text Ticket goes to the client as
   * a text from the Business number, to whoever last texted about it.
   * Returns false when it wasn't sent, so the caller can email instead.
   */
  async function textReplyToClient(ticket: DeskTicket, body: string): Promise<boolean> {
    const to = await store.findTextNumberForTicket(ticket.id);
    if (!to) {
      console.warn(`[ticket-desk] no number to text for ticket #${ticket.number}; emailing`);
      return false;
    }
    const sent = await sendText({ to, body });
    if (sent.status === "opted_out") {
      console.info(`[ticket-desk] client opted out of texts on ticket #${ticket.number}; emailing`);
      return false;
    }
    if (sent.status !== "sent") {
      console.warn(`[ticket-desk] text not sent on ticket #${ticket.number}; emailing`);
      return false;
    }
    return true;
  }

  /**
   * Give a new Ticket its Notion task (ADR-0001). At most one per Ticket;
   * a Notion failure is logged and never undoes the Ticket.
   */
  async function startNotionTask(ticket: DeskTicket, triageSummary: string | null) {
    try {
      if (await store.getTicketNotionTask(ticket.id)) return;
      const clientPageId = await store.getOrganizationNotionClient(ticket.organizationId);
      const created = await notion.createTask({ ticket, triageSummary, clientPageId });
      if (!created) return;
      await store.saveTicketNotionTask({
        ticketId: ticket.id,
        organizationId: ticket.organizationId,
        taskId: created.taskId,
        status: "To do",
      });
    } catch (error) {
      logNotionFailure("task create")(error);
    }
  }

  /**
   * A Done Ticket was reopened: set its Notion task back to To do. If Notion
   * fails, the task is marked as possibly still Done so the sync retries
   * the reopen instead of reading the old Done as a new one.
   */
  async function reopenNotionTask(ticketId: string) {
    try {
      const task = await store.getTicketNotionTask(ticketId);
      if (!task) return;
      try {
        await notion.setTaskStatus(task.taskId, "To do");
      } catch (error) {
        logNotionFailure("task reopen")(error);
        await store.setTicketNotionTaskStatus(ticketId, "Done");
        return;
      }
      await store.setTicketNotionTaskStatus(ticketId, "To do");
    } catch (error) {
      logNotionFailure("task reopen")(error);
    }
  }

  /**
   * Text Kyle's personal phone about a Ticket event and log the alert
   * (ADR-0002). Never for Logged tickets, except a Business-number text
   * that joins one: nobody else would see it. Failures are logged; they
   * never undo the event.
   */
  async function relayToKyle(
    ticket: DeskTicket,
    text: string,
    messageId: string | null,
    flags: string[] = [],
    incomingChannel?: TicketChannel,
  ) {
    if (incomingChannel !== "text" && !sendsRelayAlert(ticket.channel)) return;
    const to = config.kylePersonalPhone;
    if (!to) {
      console.warn(`[ticket-desk] KYLE_PERSONAL_PHONE unset; no Relay alert for #${ticket.number}`);
      return;
    }
    try {
      const body = formatRelayAlert(ticket, text, flags);
      const { providerMessageId, optedOut, textingOff } = await sms.send({ to, body });
      if (optedOut || textingOff) {
        console.warn(`[ticket-desk] Kyle's phone opted out; Relay alert for #${ticket.number} not sent`);
        return;
      }
      await store.recordRelayAlert({
        ticketId: ticket.id,
        messageId,
        body,
        sentAt: nowIso(),
        providerMessageId,
      });
    } catch (error) {
      logFailure("Relay alert failed")(error);
    }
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
   */
  async function deliverKyleReply(ticket: DeskTicket, author: DeskAuthor, body: string) {
    // A Logged ticket is silent: no reply text or email reaches the client.
    if (!messagesClient(ticket.channel)) return;
    if (ticket.channel === "text" && (await textReplyToClient(ticket, body))) return;
    await emailClientContacts(ticket, author, body);
  }

  /** Email a public message to the client contacts, never its author. */
  async function emailClientContacts(ticket: DeskTicket, author: DeskAuthor, body: string) {
    if (!messagesClient(ticket.channel)) return;
    const clientEmails = await store.listOrganizationMemberEmails(ticket.organizationId);
    const to = [...new Set(clientEmails)].filter((email) => email !== author.email);
    await send({ kind: "reply", to, ticket, authorEmail: author.email, body });
  }

  /**
   * After a new Ticket (any Channel): triage it, then alert Kyle with the
   * result. Runs after the response; never throws.
   */
  async function announceNewTicket(
    ticket: DeskTicket,
    billingType: BillingType | null,
    attachmentNames: string[],
  ) {
    const summary = await runTriage(ticket, billingType, attachmentNames);
    const triaged = summary
      ? { ...ticket, priority: summary.appliedPriority, category: summary.appliedCategory }
      : ticket;
    await Promise.all([
      // The first alert for a Ticket carries its triage flags; later ones don't.
      relayToKyle(ticket, newTicketAlertText(ticket), null, relayTriageFlags(summary)),
      startNotionTask(triaged, summary?.summary ?? null),
    ]);
  }

  async function postReply(
    input: ReplyInput,
    visibility: TicketMessageVisibility,
    reopensTicket: boolean,
  ): Promise<ReplyResult> {
    const ticket = await store.getTicket(input.ticketId);
    if (!ticket) return { status: "not_found" };

    const { message, duplicate } = await store.addMessage({
      ticketId: ticket.id,
      organizationId: ticket.organizationId,
      authorId: input.author.id,
      visibility,
      channel: input.channel,
      body: input.body,
      isSystem: false,
      externalMessageId: input.externalMessageId ?? null,
      createdAt: nowIso(),
    });
    if (duplicate) return { status: "duplicate", messageId: message.id };

    if (input.files && input.files.length > 0) {
      await store.attachFiles({
        ticketId: ticket.id,
        organizationId: ticket.organizationId,
        uploadedBy: input.author.id,
        visibility,
        files: input.files,
        messageId: message.id,
      });
    }

    const reopen = reopensTicket ? statusAfterReply(ticket.status) : null;
    await store.updateTicket(ticket.id, { lastActivityAt: nowIso(), ...(reopen ?? {}) });
    if (reopen && ticket.status === "done") {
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

    return { status: "posted", messageId: message.id };
  }

  async function handleClientText(
    input: ClientTextInput,
    contact: TextContact,
    receivedAt: string,
  ): Promise<Extract<ClientTextResult, { status: "opened" | "joined" }>> {
    const body = textBodyWithMedia(input.body, input.mediaCount);
    const latest = await store.findLatestTicket(contact.organizationId);

    if (latest && textJoinsTicket(latest, clock.now())) {
      const { message } = await store.addMessage({
        ticketId: latest.id,
        organizationId: latest.organizationId,
        authorId: null,
        visibility: "public",
        channel: "text",
        body,
        isSystem: false,
        createdAt: receivedAt,
      });
      const reopen = statusAfterReply(latest.status);
      await store.updateTicket(latest.id, { lastActivityAt: receivedAt, ...(reopen ?? {}) });
      if (reopen && latest.status === "done") {
        await reopenNotionTask(latest.id);
      }
      await relayToKyle(latest, body, message.id, [], "text");
      return { status: "joined", ticket: latest, messageId: message.id };
    }

    const ticket = await store.createTicket({
      organizationId: contact.organizationId,
      createdBy: null,
      type: "request",
      channel: "text",
      // Clients describe what they need; triage (and Kyle) set the rest.
      priority: "normal",
      category: null,
      title: textTicketTitle(input.body),
      description: body,
      createdAt: receivedAt,
    });

    await sendText({ to: contact.phoneE164, body: TEXT_ACKNOWLEDGEMENT });

    return {
      status: "opened",
      ticket,
      followUp: () =>
        announceNewTicket(ticket, contact.billingType, []),
    };
  }

  type RoutedReply =
    | {
        status: "rejected";
        reason: RelayReplyRejection;
        ticketId: string | null;
        unmatchedTextId?: string;
      }
    | Exclude<
        RelayReplyResult,
        { status: "rejected" } | { status: "duplicate" } | { status: "carrier_keyword" }
      >;

  /**
   * Kyle answered an "[unknown]" alert. IGNORE dismisses a pending Unmatched
   * text; once it is assigned, other replies go to its Ticket (returns null);
   * anything else is rejected so nothing reaches an unknown number.
   */
  async function answerUnmatchedAlert(
    unmatched: UnmatchedText,
    text: string,
  ): Promise<RoutedReply | null> {
    const unmatchedTextId = unmatched.id;
    if (isIgnoreReply(text)) {
      const ignored = await desk.ignoreUnmatchedText(unmatched.id);
      if (ignored.status === "ignored" || (ignored.status === "already_resolved" && ignored.outcome === "ignored")) {
        return { status: "ignored", unmatchedTextId };
      }
      return { status: "rejected", reason: "already_assigned", ticketId: unmatched.ticketId, unmatchedTextId };
    }
    if (unmatched.outcome === "assigned" && unmatched.ticketId) return null;
    return { status: "rejected", reason: "unmatched_text", ticketId: null, unmatchedTextId };
  }

  /** Split the client's latest text on `from` into its own Text Ticket. */
  async function splitLatestText(
    from: DeskTicket,
    author: DeskAuthor,
    body: string,
  ): Promise<RoutedReply> {
    const latest = from.channel === "text" ? await store.findLatestJoinedText(from.id) : null;
    if (!latest) return { status: "rejected", reason: "nothing_to_split", ticketId: from.id };

    const now = nowIso();
    const ticket = await store.createTicket({
      organizationId: from.organizationId,
      createdBy: null,
      type: "request",
      channel: "text",
      priority: "normal",
      category: null,
      title: textTicketTitle(latest.body),
      description: latest.body,
      createdAt: now,
    });
    // Replies about the new Ticket text whoever sent that text.
    await store.linkInboundText(latest.providerMessageId, ticket.id);

    const note = (ticketId: string, text: string) =>
      store
        .addMessage({
          ticketId,
          organizationId: from.organizationId,
          authorId: null,
          visibility: "internal",
          channel: "text",
          isSystem: true,
          body: text,
          createdAt: now,
        })
        .catch(logFailure("split note insert failed"));
    await note(from.id, `Split into #${ticket.number}.`);
    await note(ticket.id, `Split from #${from.number}.`);

    let messageId: string | null = null;
    if (body) {
      const posted = await postReply(
        { ticketId: ticket.id, author, body, channel: "text" },
        "public",
        false,
      );
      if (posted.status === "posted") messageId = posted.messageId;
    }

    // Confirms the new number to Kyle; plain replies now reach the new Ticket.
    await relayToKyle(ticket, `Split from #${from.number}: ${latest.body}`, null);

    return {
      status: "split",
      ticket,
      from,
      messageId,
      followUp: async () => {
        const contact = await store
          .findContactByPhone(latest.fromNumber)
          .catch(() => null);
        const summary = await runTriage(ticket, contact?.billingType ?? null, []);
        await startNotionTask(ticket, summary?.summary ?? null);
      },
    };
  }

  /** Route one of Kyle's texts to a Ticket and deliver it (ADR-0002). */
  async function routeRelayReply(text: string): Promise<RoutedReply> {
    const route = parseRelayReply(text);
    const since = new Date(clock.now().getTime() - RELAY_REPLY_WINDOW_MS).toISOString();

    let ticket: DeskTicket | null;
    if (route.kind === "number") {
      ticket = await store.findTicketByNumber(route.number);
      if (!ticket) return { status: "rejected", reason: "unknown_ticket", ticketId: null };
      const alert = await store.findLatestRelayAlert({ since, ticketId: ticket.id });
      if (!alert) return { status: "rejected", reason: "no_recent_alert", ticketId: ticket.id };
    } else {
      const alert = await store.findLatestRelayAlert({ since });
      if (!alert) return { status: "rejected", reason: "no_recent_alert", ticketId: null };
      let ticketId = alert.ticketId;
      if (ticketId === null) {
        const unmatched = alert.unmatchedTextId
          ? await store.getUnmatchedText(alert.unmatchedTextId)
          : null;
        if (!unmatched) return { status: "rejected", reason: "unmatched_text", ticketId: null };
        const answered = await answerUnmatchedAlert(unmatched, text);
        if (answered) return answered;
        ticketId = unmatched.ticketId as string;
      }
      ticket = await store.getTicket(ticketId);
      if (!ticket) return { status: "rejected", reason: "unknown_ticket", ticketId: null };
    }

    if (route.kind !== "new" && !route.body) {
      return { status: "rejected", reason: "empty", ticketId: ticket.id };
    }
    const author = await store.findAdminAuthor();
    if (!author) return { status: "rejected", reason: "no_admin_profile", ticketId: ticket.id };

    if (route.kind === "new") return splitLatestText(ticket, author, route.body);

    const posted = await postReply(
      { ticketId: ticket.id, author, body: route.body, channel: "text" },
      "public",
      false,
    );
    if (posted.status === "not_found") {
      return { status: "rejected", reason: "unknown_ticket", ticketId: null };
    }
    return { status: "relayed", ticket, messageId: posted.messageId };
  }

  /** Text Kyle an "[unknown]" Relay alert and log it. Never throws. */
  async function relayUnmatchedToKyle(unmatched: UnmatchedText) {
    const to = config.kylePersonalPhone;
    if (!to) {
      console.warn("[ticket-desk] KYLE_PERSONAL_PHONE unset; no Relay alert for an Unmatched text");
      return;
    }
    try {
      const body = formatUnmatchedAlert(unmatched.fromNumber, unmatched.body);
      const { providerMessageId, optedOut, textingOff } = await sms.send({ to, body });
      if (optedOut || textingOff) {
        console.warn("[ticket-desk] Kyle's phone opted out; Unmatched text alert not sent");
        return;
      }
      await store.recordRelayAlert({
        ticketId: null,
        unmatchedTextId: unmatched.id,
        messageId: null,
        body,
        sentAt: nowIso(),
        providerMessageId,
      });
    } catch (error) {
      logFailure("Relay alert failed")(error);
    }
  }

  /**
   * A text from a number not saved to any client: record it as a pending
   * Unmatched text (never a Ticket) and alert Kyle. Nothing is sent back.
   */
  async function receiveUnmatchedText(input: ClientTextInput): Promise<ClientTextResult> {
    const receivedAt = nowIso();
    const claimed = await store.claimInboundText({
      providerMessageId: input.providerMessageId,
      fromNumber: input.from,
      receivedAt,
    });
    if (!claimed) return { status: "duplicate" };

    let unmatchedText: UnmatchedText;
    try {
      unmatchedText = await store.recordUnmatchedText({
        providerMessageId: input.providerMessageId,
        fromNumber: input.from,
        body: textBodyWithMedia(input.body, input.mediaCount),
        receivedAt,
      });
    } catch (error) {
      await store
        .releaseInboundText(input.providerMessageId)
        .catch(logFailure("inbound text release failed"));
      throw error;
    }
    await relayUnmatchedToKyle(unmatchedText);
    return { status: "unmatched", unmatchedText };
  }

  const unassign = { outcome: "pending", organizationId: null, ticketId: null, resolvedAt: null } as const;

  async function resolvedOutcome(id: string): Promise<Exclude<UnmatchedTextOutcome, "pending">> {
    const current = await store.getUnmatchedText(id);
    return current?.outcome === "ignored" ? "ignored" : "assigned";
  }

  const desk = {
    /** Look up a Ticket, e.g. so a route can check who may act on it. */
    getTicket(ticketId: string) {
      return store.getTicket(ticketId);
    },

    /** A client opened a Ticket in the portal. */
    async createPortalTicket(input: PortalTicketInput): Promise<CreatedTicket> {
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

      const files = input.files ?? [];
      if (files.length > 0) {
        await store.attachFiles({
          ticketId: ticket.id,
          organizationId: ticket.organizationId,
          uploadedBy: input.author.id,
          visibility: "public",
          files,
        });
      }

      const followUp = () =>
        announceNewTicket(
          ticket,
          input.organization.billingType,
          files.map((file) => file.name),
        );

      return { ticket, followUp };
    },

    /**
     * A text from a saved client number to the Business number. It joins the
     * client's latest Ticket if that changed in the last 3 days (reopening it
     * if needed); otherwise it opens a Text Ticket and the client gets one
     * acknowledgement. A number not saved to any client becomes an
     * Unmatched text and Kyle gets an "[unknown]" Relay alert.
     */
    async receiveClientText(input: ClientTextInput): Promise<ClientTextResult> {
      if (config.kylePersonalPhone && input.from === config.kylePersonalPhone) {
        return { status: "personal_number" };
      }
      const keyword = input.mediaCount === 0 ? carrierKeyword(input.body) : null;
      if (keyword) return handleCarrierKeyword(input, keyword);
      const contact = await store.findContactByPhone(input.from);
      if (!contact) return receiveUnmatchedText(input);

      const receivedAt = nowIso();
      const claimed = await store.claimInboundText({
        providerMessageId: input.providerMessageId,
        fromNumber: contact.phoneE164,
        receivedAt,
      });
      if (!claimed) return { status: "duplicate" };

      try {
        const result = await handleClientText(input, contact, receivedAt);
        await store
          .linkInboundText(input.providerMessageId, result.ticket.id)
          .catch(logFailure("inbound text link failed"));
        return result;
      } catch (error) {
        // Let the provider's retry try again rather than lose the text.
        await store
          .releaseInboundText(input.providerMessageId)
          .catch(logFailure("inbound text release failed"));
        throw error;
      }
    },

    /**
     * Kyle texted the Business number from his personal phone. A plain reply
     * goes to the Ticket in his latest Relay alert, `#12 …` to Ticket 12, and
     * `#new …` splits the client's latest text into a new Ticket. It is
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

      const claimed = await store.claimRelayReply({
        providerMessageId: input.providerMessageId,
        body: input.body,
        receivedAt: nowIso(),
      });
      if (!claimed) return { status: "duplicate" };

      let routed: RoutedReply;
      try {
        routed = await routeRelayReply(input.body);
      } catch (error) {
        // Let the provider's retry try again rather than lose the reply.
        await store
          .releaseRelayReply(input.providerMessageId)
          .catch(logFailure("Relay reply release failed"));
        throw error;
      }

      if (routed.status === "rejected") {
        console.warn(`[ticket-desk] Relay reply rejected: ${routed.reason}`);
        await store
          .finishRelayReply(input.providerMessageId, {
            outcome: "rejected",
            reason: routed.reason,
            ticketId: routed.ticketId,
            messageId: null,
            ...(routed.unmatchedTextId ? { unmatchedTextId: routed.unmatchedTextId } : {}),
          })
          .catch(logFailure("Relay reply log failed"));
        await noticeToKyle(relayRejectionNotices[routed.reason]);
        return { status: "rejected", reason: routed.reason };
      }

      if (routed.status === "ignored") {
        await store
          .finishRelayReply(input.providerMessageId, {
            outcome: "ignored",
            reason: null,
            ticketId: null,
            messageId: null,
            unmatchedTextId: routed.unmatchedTextId,
          })
          .catch(logFailure("Relay reply log failed"));
        return routed;
      }

      await store
        .finishRelayReply(input.providerMessageId, {
          outcome: routed.status,
          reason: null,
          ticketId: routed.ticket.id,
          messageId: routed.messageId,
        })
        .catch(logFailure("Relay reply log failed"));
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
      if (result.status !== "sent") {
        await store
          .releaseWelcomeText(phoneE164)
          .catch(logFailure("welcome text release failed"));
      }
      return result;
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
     * contact (so the next text matches automatically) and a Text Ticket
     * opens from it. Other pending texts from the same number join that
     * Ticket. No acknowledgement or Relay alert: Kyle acted himself.
     */
    async assignUnmatchedText(input: AssignUnmatchedTextInput): Promise<AssignUnmatchedTextResult> {
      const unmatched = await store.getUnmatchedText(input.unmatchedTextId);
      if (!unmatched) return { status: "not_found" };
      if (unmatched.outcome !== "pending") {
        return { status: "already_resolved", outcome: unmatched.outcome };
      }
      const phoneE164 = unmatched.fromNumber;
      const organizationId = input.organization.id;
      const existing = await store.findContactByPhone(phoneE164);
      if (existing && existing.organizationId !== organizationId) return { status: "number_taken" };

      const now = nowIso();
      const assignment = { outcome: "assigned", organizationId, resolvedAt: now } as const;
      // Claimed first, so a concurrent assign or ignore can't also win.
      if (!(await store.updateUnmatchedText(unmatched.id, assignment, { expectedOutcome: "pending" }))) {
        return { status: "already_resolved", outcome: await resolvedOutcome(unmatched.id) };
      }
      const claimed: UnmatchedText[] = [unmatched];

      try {
        if (!existing) {
          const saved = await store.saveContactPhone({
            organizationId,
            contactName: input.contactName,
            phoneE164,
          });
          if (!saved) {
            await store.updateUnmatchedText(unmatched.id, unassign, { expectedOutcome: "assigned" });
            return { status: "number_taken" };
          }
        }

        for (const other of await store.listPendingUnmatchedTexts(phoneE164)) {
          if (await store.updateUnmatchedText(other.id, assignment, { expectedOutcome: "pending" })) {
            claimed.push(other);
          }
        }
        claimed.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        const [first, ...rest] = claimed;

        const ticket = await store.createTicket({
          organizationId,
          createdBy: null,
          type: "request",
          channel: "text",
          priority: "normal",
          category: null,
          title: textTicketTitle(first.body),
          description: first.body,
          createdAt: now,
        });
        for (const text of rest) {
          await store.addMessage({
            ticketId: ticket.id,
            organizationId,
            authorId: null,
            visibility: "public",
            channel: "text",
            body: text.body,
            isSystem: false,
            createdAt: text.receivedAt,
          });
        }
        for (const text of claimed) {
          await store.updateUnmatchedText(text.id, { ticketId: ticket.id }, { expectedOutcome: "assigned" });
          // Kyle's replies on the Ticket text this number.
          await store
            .linkInboundText(text.providerMessageId, ticket.id)
            .catch(logFailure("inbound text link failed"));
        }

        return {
          status: "assigned",
          ticket,
          followUp: async () => {
            const summary = await runTriage(ticket, input.organization.billingType, []);
            await startNotionTask(ticket, summary?.summary ?? null);
            if (!existing) {
              await desk
                .welcomeContactNumber(phoneE164)
                .catch(logFailure("welcome text failed"));
            }
          },
        };
      } catch (error) {
        // Leave them pending so Kyle can try again.
        for (const text of claimed) {
          await store
            .updateUnmatchedText(text.id, unassign, { expectedOutcome: "assigned" })
            .catch(logFailure("Unmatched text release failed"));
        }
        throw error;
      }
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

    /** Kyle replied (admin screen or email), publicly or as an internal note. */
    recordKyleReply(input: KyleReplyInput): Promise<ReplyResult> {
      return postReply(input, input.visibility, false);
    },

    /** Kyle set the Ticket state. Only Done tells the client, once. */
    async setTicketState(input: SetTicketStateInput): Promise<SetTicketStateResult> {
      const ticket = await store.getTicket(input.ticketId);
      if (!ticket) return { status: "not_found" };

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
        { expectedStatus: ticket.status },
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
          body: `Status changed from ${ticketStatusLabels[ticket.status]} to ${ticketStatusLabels[next]}.`,
          createdAt: now,
        })
        .catch(logFailure("status note insert failed"));

      if (plan.notifyClientDone && messagesClient(ticket.channel)) {
        // A Text Ticket's Done notice is a text, like Kyle's replies; it is
        // emailed only when the text can't be sent.
        const texted =
          ticket.channel === "text" && (await textReplyToClient(ticket, doneText(ticket.number)));
        if (!texted) {
          const to = await store.listOrganizationMemberEmails(ticket.organizationId);
          await send({ kind: "done", to, ticket: { ...ticket, status: next } });
        }
      }

      return { status: "changed", from: ticket.status, to: next };
    },

    /**
     * Bring Notion's task Status back to the desk (ADR-0001), run on a
     * schedule. A task newly Done in Notion sets its Ticket to Done, which
     * sends the single Done notice. Nothing else syncs from Notion.
     *
     * The stored task status is what the desk last saw or set in Notion.
     * "Done" on an unfinished Ticket means a reopen couldn't set the task
     * back to To do yet; that is retried here instead of being read as a
     * fresh Done, so a stale Done never sends a second notice.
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
          const notionDone = (await notion.getTaskStatus(task.taskId)) === "Done";

          if (task.status === "Done") {
            if (notionDone) {
              await notion.setTaskStatus(task.taskId, "To do");
              result.reopened += 1;
            }
            await store.setTicketNotionTaskStatus(task.ticketId, "To do", {
              expectedStatus: "Done",
            });
            continue;
          }

          if (!notionDone) continue;
          const changed = await desk.setTicketState({
            ticketId: task.ticketId,
            status: "done",
            actorId: null,
          });
          await store.setTicketNotionTaskStatus(task.ticketId, "Done", {
            expectedStatus: "To do",
          });
          if (changed.status === "changed") result.done += 1;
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
