/**
 * The ticket desk: the one module every Ticket event goes through. It owns
 * the Ticket state and notification rules; routes authenticate, validate
 * input and hand the event here. It depends only on its ports, so tests
 * drive it with the in-memory fakes in `testing.ts`.
 */
import { ticketStatusLabels } from "@/lib/crm";
import { BUSINESS_EMAIL } from "@/data/contact";
import type {
  DeskEmail,
  DeskPorts,
  DeskTicket,
  SmsGateway,
  TextContact,
  TicketStore,
  TriageEmailSummary,
} from "@/lib/ticketDesk/ports";
import {
  carrierKeyword,
  type CarrierKeyword,
  messagesClient,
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
   * Triage and Kyle's alert. Run it after the response is sent (Next's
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

/** Sent once, when a client's text opens a new Ticket. */
export const TEXT_ACKNOWLEDGEMENT = "Got it — I'll follow up shortly. — Kyle";

/** The reply to HELP (and INFO): who this is and how to reach Kyle. */
export const TEXT_HELP_REPLY = `KYGR Solutions: Kyle's business line. Text here anytime, or email ${BUSINESS_EMAIL}. Msg & data rates may apply. Reply STOP to opt out.`;

/** Sent once to each contact number saved during Client setup. */
export const WELCOME_TEXT =
  "This is Kyle's business line. Text here anytime and I'll track it. Reply STOP to opt out.";

/**
 * A text the desk tried to send. `not_sent` covers a disabled gateway (no
 * A2P approval yet) and a failed send; the failure is logged.
 */
export type SendTextResult =
  | { status: "sent" }
  | { status: "opted_out" }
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
  | { status: "unknown_number" }
  /** STOP and START set or clear the number's opt-out; HELP gets a contact reply. */
  | { status: "carrier_keyword"; keyword: CarrierKeyword };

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
 * STOP (until START). Every desk text goes through this, so a new kind of
 * text (Done notices, alerts) can't skip the opt-out.
 */
function withOptOuts(gateway: SmsGateway, store: TicketStore) {
  return {
    async send(message: { to: string; body: string }) {
      if (await store.isTextOptedOut(message.to)) {
        console.info("[ticket-desk] text to an opted-out number suppressed");
        return { providerMessageId: null, optedOut: true };
      }
      return { ...(await gateway.send(message)), optedOut: false };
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
      const { providerMessageId, optedOut } = await sms.send(message);
      if (optedOut) return { status: "opted_out" };
      return providerMessageId ? { status: "sent" } : { status: "not_sent" };
    } catch (error) {
      logFailure("text failed")(error);
      return { status: "not_sent" };
    }
  }

  /**
   * STOP, START and HELP from any number: record or clear its opt-out, or
   * answer HELP. Retries are claimed like any inbound text, so HELP is
   * answered once.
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
      if (keyword === "help") {
        await sendText({ to: input.from, body: TEXT_HELP_REPLY });
      } else {
        await store.setTextOptOut(input.from, keyword === "stop", receivedAt);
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
   * Kyle's reply on a Text Ticket goes to the client as a text from the
   * Business number, to whoever last texted about it. Returns false when
   * there is no number to text, so the caller can email instead.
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

  /** Email a public message to Kyle and the client contacts, never its author. */
  async function announceReply(
    ticket: DeskTicket,
    author: DeskAuthor,
    body: string,
    fromKyle: boolean,
  ) {
    // A Logged ticket is silent: no reply text or email reaches the client.
    const toClient = messagesClient(ticket.channel);
    const textedClient =
      toClient && fromKyle && ticket.channel === "text"
        ? await textReplyToClient(ticket, body)
        : false;
    const clientEmails =
      toClient && !textedClient
        ? await store.listOrganizationMemberEmails(ticket.organizationId)
        : [];
    const notAuthor = (email: string) => email !== author.email;
    const unique = (emails: string[]) => [...new Set(emails)].filter(notAuthor);

    await Promise.all([
      send({
        kind: "reply",
        audience: "admin",
        to: unique(config.adminEmails),
        ticket,
        authorEmail: author.email,
        body,
      }),
      send({
        kind: "reply",
        audience: "client",
        to: unique(clientEmails),
        ticket,
        authorEmail: author.email,
        body,
      }),
    ]);
  }

  /**
   * After a new Ticket (any Channel): triage it, then alert Kyle with the
   * result. Runs after the response; never throws.
   */
  async function announceNewTicket(
    ticket: DeskTicket,
    billingType: BillingType | null,
    attachmentNames: string[],
    createdByLabel: string,
  ) {
    const summary = await runTriage(ticket, billingType, attachmentNames);
    const triaged = summary
      ? { ...ticket, priority: summary.appliedPriority, category: summary.appliedCategory }
      : ticket;
    await Promise.all([
      send({
        kind: "ticket_created",
        to: config.adminEmails,
        ticket: triaged,
        createdByEmail: createdByLabel,
        triage: summary,
      }),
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
      await announceReply(ticket, input.author, input.body, !reopensTicket);
    }

    return { status: "posted", messageId: message.id };
  }

  /** How a texting client appears in Kyle's emails (they have no login). */
  function textAuthorLabel(contact: TextContact) {
    return `${contact.contactName} (${contact.phoneE164}) by text`;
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
      await send({
        kind: "reply",
        audience: "admin",
        to: config.adminEmails,
        ticket: latest,
        authorEmail: textAuthorLabel(contact),
        body,
      });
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
        announceNewTicket(ticket, contact.billingType, [], textAuthorLabel(contact)),
    };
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
          input.author.email,
        );

      return { ticket, followUp };
    },

    /**
     * A text from a saved client number to the Business number. It joins the
     * client's latest Ticket if that changed in the last 3 days (reopening it
     * if needed); otherwise it opens a Text Ticket and the client gets one
     * acknowledgement. Unknown numbers are ignored for now.
     */
    async receiveClientText(input: ClientTextInput): Promise<ClientTextResult> {
      const keyword = input.mediaCount === 0 ? carrierKeyword(input.body) : null;
      if (keyword) return handleCarrierKeyword(input, keyword);
      const contact = await store.findContactByPhone(input.from);
      if (!contact) return { status: "unknown_number" };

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
        // No "ticket_created" alert: Kyle logged it himself.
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
        const to = await store.listOrganizationMemberEmails(ticket.organizationId);
        await send({ kind: "done", to, ticket: { ...ticket, status: next } });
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
