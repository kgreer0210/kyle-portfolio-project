/**
 * Production adapters for the ticket desk's ports: Supabase (service role),
 * Resend, the OpenRouter triage, and the system clock. The SMS gateway and
 * Notion tasks are no-ops until their tickets land. Server-only: never import
 * this from client components.
 */
import { getAdminNotificationEmails, ticketCategoryLabels, ticketPriorityLabels } from "@/lib/crm";
import {
  listOrganizationMemberEmails,
  sendTicketCreatedEmail,
  sendTicketDoneEmail,
  sendTicketReplyEmail,
} from "@/lib/crm-notifications";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { uploadTicketAttachments } from "@/lib/ticket-attachments";
import { createTicketDesk } from "@/lib/ticketDesk/desk";
import type {
  Clock,
  DeskMessage,
  DeskTicket,
  Mailer,
  NotionTasks,
  SmsGateway,
  TicketPatch,
  TicketStore,
  Triage,
} from "@/lib/ticketDesk/ports";
import { loadProjectScope } from "@/lib/ticketProjects";
import { triageTicket } from "@/lib/ticketTriage";
import type {
  TicketCategory,
  TicketChannel,
  TicketMessageVisibility,
  TicketPriority,
  TicketStatus,
  TicketType,
} from "@/types/crm";

type AdminSupabase = ReturnType<typeof createAdminSupabaseClient>;

const ticketColumns =
  "id, number, organization_id, created_by, type, channel, status, priority, category, title, description, done_at, last_activity_at, ai_triaged_at, created_at, organizations(name)";

const messageColumns =
  "id, ticket_id, organization_id, author_id, visibility, channel, body, is_system, external_message_id, created_at";

function toDeskTicket(row: Record<string, unknown>): DeskTicket {
  return {
    id: row.id as string,
    number: row.number as number,
    organizationId: row.organization_id as string,
    organizationName:
      (row.organizations as { name?: string | null } | null)?.name || "Unknown organization",
    createdBy: (row.created_by as string | null) ?? null,
    type: row.type as TicketType,
    channel: row.channel as TicketChannel,
    status: row.status as TicketStatus,
    priority: row.priority as TicketPriority,
    category: (row.category as TicketCategory | null) ?? null,
    title: row.title as string,
    description: row.description as string,
    doneAt: (row.done_at as string | null) ?? null,
    lastActivityAt: row.last_activity_at as string,
    aiTriagedAt: (row.ai_triaged_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

function toDeskMessage(row: Record<string, unknown>): DeskMessage {
  return {
    id: row.id as string,
    ticketId: row.ticket_id as string,
    organizationId: row.organization_id as string,
    authorId: (row.author_id as string | null) ?? null,
    visibility: row.visibility as TicketMessageVisibility,
    channel: row.channel as TicketChannel,
    body: row.body as string,
    isSystem: Boolean(row.is_system),
    externalMessageId: (row.external_message_id as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

function toTicketRow(patch: TicketPatch) {
  const row: Record<string, unknown> = {};
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.priority !== undefined) row.priority = patch.priority;
  if (patch.category !== undefined) row.category = patch.category;
  if (patch.doneAt !== undefined) row.done_at = patch.doneAt;
  if (patch.lastActivityAt !== undefined) row.last_activity_at = patch.lastActivityAt;
  if (patch.aiTriagedAt !== undefined) row.ai_triaged_at = patch.aiTriagedAt;
  return row;
}

export function createSupabaseTicketStore(supabase: AdminSupabase): TicketStore {
  return {
    async createTicket(input) {
      const { data, error } = await supabase
        .from("tickets")
        .insert({
          organization_id: input.organizationId,
          created_by: input.createdBy,
          type: input.type,
          channel: input.channel,
          status: "open",
          priority: input.priority,
          category: input.category,
          title: input.title,
          description: input.description,
          last_activity_at: input.createdAt,
        })
        .select(ticketColumns)
        .single();
      if (error || !data) {
        throw error || new Error("Unable to create the ticket.");
      }
      return toDeskTicket(data);
    },

    async getTicket(ticketId) {
      const { data, error } = await supabase
        .from("tickets")
        .select(ticketColumns)
        .eq("id", ticketId)
        .maybeSingle();
      if (error) throw error;
      return data ? toDeskTicket(data) : null;
    },

    async addMessage(input) {
      const { data, error } = await supabase
        .from("ticket_messages")
        .insert({
          ticket_id: input.ticketId,
          organization_id: input.organizationId,
          author_id: input.authorId,
          visibility: input.visibility,
          channel: input.channel,
          body: input.body,
          is_system: input.isSystem,
          external_message_id: input.externalMessageId ?? null,
        })
        .select(messageColumns)
        .single();

      if (error || !data) {
        // Unique violation on external_message_id: already posted.
        if (error?.code === "23505" && input.externalMessageId) {
          const { data: existing } = await supabase
            .from("ticket_messages")
            .select(messageColumns)
            .eq("external_message_id", input.externalMessageId)
            .maybeSingle();
          if (existing) {
            return { message: toDeskMessage(existing), duplicate: true };
          }
        }
        throw error || new Error("Unable to save the message.");
      }
      return { message: toDeskMessage(data), duplicate: false };
    },

    async attachFiles(input) {
      await uploadTicketAttachments(input);
    },

    async updateTicket(ticketId, patch, options) {
      let query = supabase.from("tickets").update(toTicketRow(patch)).eq("id", ticketId);
      if (options?.expectedStatus) {
        query = query.eq("status", options.expectedStatus);
      }
      const { data, error } = await query.select("id").maybeSingle();
      if (error) throw error;
      return Boolean(data);
    },

    listOrganizationMemberEmails(organizationId) {
      return listOrganizationMemberEmails(organizationId);
    },
  };
}

export const resendMailer: Mailer = {
  async send(email) {
    const { ticket } = email;
    if (email.kind === "ticket_created") {
      const triage = email.triage;
      await sendTicketCreatedEmail({
        to: email.to,
        organizationName: ticket.organizationName,
        ticketId: ticket.id,
        title: ticket.title,
        createdByEmail: email.createdByEmail,
        priorityLabel: ticketPriorityLabels[ticket.priority],
        triage: triage
          ? {
              summary: triage.summary,
              appliedPriorityLabel: ticketPriorityLabels[triage.appliedPriority],
              appliedCategoryLabel: triage.appliedCategory
                ? ticketCategoryLabels[triage.appliedCategory]
                : null,
              missingInfo: triage.missingInfo,
              clarifyingQuestions: triage.clarifyingQuestions,
              workScope: triage.workScope,
              billingAssessment: triage.billingAssessment,
              likelyOutOfScope: triage.likelyOutOfScope,
            }
          : undefined,
      });
      return;
    }
    if (email.kind === "reply") {
      await sendTicketReplyEmail({
        audience: email.audience,
        to: email.to,
        organizationName: ticket.organizationName,
        ticketId: ticket.id,
        title: ticket.title,
        authorEmail: email.authorEmail,
        body: email.body,
      });
      return;
    }
    await sendTicketDoneEmail({ to: email.to, ticketId: ticket.id, title: ticket.title });
  },
};

/** Texting isn't wired yet; nothing calls this until the SMS tickets land. */
export const disabledSmsGateway: SmsGateway = {
  async send(message) {
    console.info("[ticket-desk] SMS gateway disabled; not sending to", message.to);
    return { providerMessageId: null };
  },
};

/** Notion sync isn't wired yet. */
export const noopNotionTasks: NotionTasks = {
  async createTask() {
    return null;
  },
  async setTaskStatus() {},
};

export function createOpenRouterTriage(supabase: AdminSupabase): Triage {
  return {
    async analyze({ ticket, billingType, attachmentNames }) {
      // Project scope, while Projects exist (retired by #162).
      const { data: row } = await supabase
        .from("tickets")
        .select("project_id")
        .eq("id", ticket.id)
        .maybeSingle();
      const projectId = (row?.project_id as string | null) ?? null;
      const projectScope = projectId
        ? await loadProjectScope(supabase, projectId).catch((error) => {
            console.error("Project scope load error:", error);
            return null;
          })
        : null;

      const triage = await triageTicket({
        type: ticket.type,
        title: ticket.title,
        description: ticket.description,
        clientPriority: ticket.priority,
        clientCategory: ticket.category,
        organizationName: ticket.organizationName,
        billingType,
        attachmentNames,
        projectScope,
      });
      return triage ? { triage, hasScope: Boolean(projectScope) } : null;
    },
  };
}

export const systemClock: Clock = { now: () => new Date() };

/** The desk wired to production adapters. Create one per request. */
export function createProductionTicketDesk() {
  const supabase = createAdminSupabaseClient();
  return createTicketDesk({
    store: createSupabaseTicketStore(supabase),
    mailer: resendMailer,
    sms: disabledSmsGateway,
    notion: noopNotionTasks,
    triage: createOpenRouterTriage(supabase),
    clock: systemClock,
    config: { adminEmails: getAdminNotificationEmails() },
  });
}
