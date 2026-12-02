/**
 * The ticket desk: the one module every Ticket event goes through. It owns
 * the Ticket state and notification rules; routes authenticate, validate
 * input and hand the event here. It depends only on its ports, so tests
 * drive it with the in-memory fakes in `testing.ts`.
 */
import { ticketStatusLabels } from "@/lib/crm";
import type {
  DeskEmail,
  DeskPorts,
  DeskTicket,
  TriageEmailSummary,
} from "@/lib/ticketDesk/ports";
import { messagesClient, statusAfterReply } from "@/lib/ticketDesk/rules";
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
  actorId: string;
}

export type SetTicketStateResult =
  | { status: "changed"; from: TicketStatus; to: TicketStatus }
  | { status: "unchanged" }
  | { status: "invalid" }
  | { status: "not_found" }
  | { status: "conflict" };

export type TicketDesk = ReturnType<typeof createTicketDesk>;

function logFailure(what: string) {
  return (error: unknown) => {
    console.error(`[ticket-desk] ${what}:`, error);
  };
}

export function createTicketDesk(ports: DeskPorts) {
  const { store, mailer, notion, triage, clock, config } = ports;

  const nowIso = () => clock.now().toISOString();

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
   * Create the Ticket's Notion task. Failures are logged and never block the
   * Ticket.
   *
   * Seam for Notion sync (#166): this is the one place the desk opens a task.
   * #166 saves the returned task ID (admin-only) and calls this for every new
   * Ticket, not only Logged ones.
   */
  async function openNotionTask(ticket: DeskTicket, triageSummary: string | null) {
    try {
      return await notion.createTask({ ticket, triageSummary });
    } catch (error) {
      logFailure("Notion task creation failed")(error);
      return null;
    }
  }

  /** Email a public message to Kyle and the client contacts, never its author. */
  async function announceReply(ticket: DeskTicket, author: DeskAuthor, body: string) {
    const clientEmails = messagesClient(ticket.channel)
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

    if (visibility === "public") {
      await announceReply(ticket, input.author, input.body);
    }

    return { status: "posted", messageId: message.id };
  }

  return {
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

      const followUp = async () => {
        const summary = await runTriage(
          ticket,
          input.organization.billingType,
          files.map((file) => file.name),
        );
        const triaged = summary
          ? { ...ticket, priority: summary.appliedPriority, category: summary.appliedCategory }
          : ticket;
        await send({
          kind: "ticket_created",
          to: config.adminEmails,
          ticket: triaged,
          createdByEmail: input.author.email,
          triage: summary,
        });
      };

      return { ticket, followUp };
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
        await openNotionTask(ticket, summary?.summary ?? null);
        // No "ticket_created" alert: Kyle logged it himself.
      };

      return { ticket, followUp };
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
  };
}
