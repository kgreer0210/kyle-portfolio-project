/**
 * In-memory fakes for every ticket desk port. These are shared test fixtures:
 * desk tests seed a starting state, fire an event, and assert on what the
 * fakes hold afterwards (Ticket state, emails sent and to whom, texts,
 * Notion tasks), never on which port method was called.
 *
 * Later tickets extend these fakes (contacts and numbers, Relay alert log,
 * Notion links) rather than writing their own.
 */
import { createTicketDesk } from "@/lib/ticketDesk/desk";
import type {
  AttachFilesInput,
  Clock,
  DeskConfig,
  DeskEmail,
  DeskMessage,
  DeskTicket,
  Mailer,
  NewMessage,
  NewTicket,
  NotionTasks,
  NotionTaskStatus,
  SmsGateway,
  TicketPatch,
  TicketStore,
  Triage,
  TriageAnalysis,
  TriageRequest,
} from "@/lib/ticketDesk/ports";
import type { TicketTriage } from "@/lib/ticketTriage";
import type { BillingType } from "@/types/crm";

export interface FakeOrganization {
  id: string;
  name: string;
  billingType?: BillingType | null;
  memberEmails?: string[];
}

export interface InMemoryTicketStore extends TicketStore {
  readonly organizations: Map<string, FakeOrganization>;
  readonly tickets: Map<string, DeskTicket>;
  readonly messages: DeskMessage[];
  readonly attachments: Array<Omit<AttachFilesInput, "files"> & { fileNames: string[] }>;
  addOrganization(organization: FakeOrganization): FakeOrganization;
  /** Seed an existing Ticket; unspecified fields get sensible defaults. */
  seedTicket(ticket: Partial<DeskTicket> & { organizationId: string }): DeskTicket;
  messagesFor(ticketId: string): DeskMessage[];
}

export function createInMemoryTicketStore(): InMemoryTicketStore {
  const organizations = new Map<string, FakeOrganization>();
  const tickets = new Map<string, DeskTicket>();
  const messages: DeskMessage[] = [];
  const attachments: InMemoryTicketStore["attachments"] = [];
  let ticketSeq = 0;
  let messageSeq = 0;

  function organizationName(organizationId: string) {
    return organizations.get(organizationId)?.name ?? "Unknown organization";
  }

  function insertTicket(input: NewTicket, overrides: Partial<DeskTicket> = {}): DeskTicket {
    ticketSeq += 1;
    const ticket: DeskTicket = {
      id: `ticket-${ticketSeq}`,
      number: ticketSeq,
      organizationName: organizationName(input.organizationId),
      status: "open",
      doneAt: null,
      lastActivityAt: input.createdAt,
      aiTriagedAt: null,
      ...input,
      ...overrides,
    };
    tickets.set(ticket.id, ticket);
    return { ...ticket };
  }

  return {
    organizations,
    tickets,
    messages,
    attachments,

    addOrganization(organization) {
      organizations.set(organization.id, organization);
      return organization;
    },

    seedTicket(seed) {
      const createdAt = seed.createdAt ?? "2026-11-01T12:00:00.000Z";
      return insertTicket(
        {
          organizationId: seed.organizationId,
          createdBy: seed.createdBy ?? null,
          type: seed.type ?? "request",
          channel: seed.channel ?? "portal",
          priority: seed.priority ?? "normal",
          category: seed.category ?? null,
          title: seed.title ?? "Seeded ticket",
          description: seed.description ?? "Seeded description",
          createdAt,
        },
        seed,
      );
    },

    messagesFor(ticketId) {
      return messages.filter((message) => message.ticketId === ticketId);
    },

    async createTicket(input) {
      return insertTicket(input);
    },

    async getTicket(ticketId) {
      const ticket = tickets.get(ticketId);
      return ticket ? { ...ticket } : null;
    },

    async addMessage(input: NewMessage) {
      if (input.externalMessageId) {
        const existing = messages.find(
          (message) => message.externalMessageId === input.externalMessageId,
        );
        if (existing) {
          return { message: { ...existing }, duplicate: true };
        }
      }
      messageSeq += 1;
      const message: DeskMessage = {
        id: `message-${messageSeq}`,
        ticketId: input.ticketId,
        organizationId: input.organizationId,
        authorId: input.authorId,
        visibility: input.visibility,
        channel: input.channel,
        body: input.body,
        isSystem: input.isSystem,
        externalMessageId: input.externalMessageId ?? null,
        createdAt: input.createdAt,
      };
      messages.push(message);
      return { message: { ...message }, duplicate: false };
    },

    async attachFiles({ files, ...rest }) {
      attachments.push({ ...rest, fileNames: files.map((file) => file.name) });
    },

    async updateTicket(ticketId, patch: TicketPatch, options) {
      const ticket = tickets.get(ticketId);
      if (!ticket) return false;
      if (options?.expectedStatus && ticket.status !== options.expectedStatus) {
        return false;
      }
      tickets.set(ticketId, { ...ticket, ...patch });
      return true;
    },

    async listOrganizationMemberEmails(organizationId) {
      return [...(organizations.get(organizationId)?.memberEmails ?? [])];
    },
  };
}

export interface RecordingMailer extends Mailer {
  readonly sent: DeskEmail[];
  /** Emails of one kind (and audience, for replies). */
  sentOf(kind: DeskEmail["kind"], audience?: "admin" | "client"): DeskEmail[];
}

export function createRecordingMailer(): RecordingMailer {
  const sent: DeskEmail[] = [];
  return {
    sent,
    async send(email) {
      // Mirrors the Resend adapter: an email with nobody to send to is dropped.
      if (email.to.length === 0) return;
      sent.push(email);
    },
    sentOf(kind, audience) {
      return sent.filter(
        (email) =>
          email.kind === kind &&
          (audience === undefined || (email.kind === "reply" && email.audience === audience)),
      );
    },
  };
}

export interface RecordingSmsGateway extends SmsGateway {
  readonly sent: Array<{ to: string; body: string }>;
}

export function createRecordingSmsGateway(): RecordingSmsGateway {
  const sent: Array<{ to: string; body: string }> = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
      return { providerMessageId: `SM${sent.length}` };
    },
  };
}

export interface FakeNotionTasks extends NotionTasks {
  readonly tasks: Map<string, { ticketId: string; status: NotionTaskStatus; triageSummary: string | null }>;
  /** Make every call fail, to prove Notion failures never block the desk. */
  failing: boolean;
}

export function createFakeNotionTasks(): FakeNotionTasks {
  const tasks: FakeNotionTasks["tasks"] = new Map();
  const fake: FakeNotionTasks = {
    tasks,
    failing: false,
    async createTask({ ticket, triageSummary }) {
      if (fake.failing) throw new Error("Notion is down");
      const taskId = `notion-task-${tasks.size + 1}`;
      tasks.set(taskId, { ticketId: ticket.id, status: "To do", triageSummary });
      return { taskId };
    },
    async setTaskStatus(taskId, status) {
      if (fake.failing) throw new Error("Notion is down");
      const task = tasks.get(taskId);
      if (task) tasks.set(taskId, { ...task, status });
    },
  };
  return fake;
}

/** A complete triage result; override fields per test. */
export function triageResult(overrides: Partial<TicketTriage> = {}): TicketTriage {
  return {
    summary: "Client needs the contact form fixed.",
    suggested_priority: "high",
    priority_reasoning: "Leads are being lost.",
    suggested_category: "website",
    category_confidence: "high",
    missing_info: [],
    clarifying_questions: [],
    work_scope: "minor",
    work_scope_reasoning: "Small fix.",
    likely_out_of_scope: false,
    scope_reasoning: "",
    ...overrides,
  };
}

export interface FakeTriage extends Triage {
  /** What the next analysis returns, or an Error to throw. */
  next: TriageAnalysis | null | Error;
  readonly requests: TriageRequest[];
}

export function createFakeTriage(
  next: TriageAnalysis | null | Error = { triage: triageResult(), hasScope: false },
): FakeTriage {
  const fake: FakeTriage = {
    next,
    requests: [],
    async analyze(request) {
      fake.requests.push(request);
      if (fake.next instanceof Error) throw fake.next;
      return fake.next;
    },
  };
  return fake;
}

export interface FixedClock extends Clock {
  set(iso: string): void;
}

export function fixedClock(iso = "2026-12-02T15:00:00.000Z"): FixedClock {
  let current = new Date(iso);
  return {
    now: () => new Date(current),
    set(next) {
      current = new Date(next);
    },
  };
}

export const testAdminEmail = "kyle@kygrsolutions.com";

/** A desk wired to fresh fakes, plus the fakes for seeding and assertions. */
export function createTestDesk(config: Partial<DeskConfig> = {}) {
  const ports = {
    store: createInMemoryTicketStore(),
    mailer: createRecordingMailer(),
    sms: createRecordingSmsGateway(),
    notion: createFakeNotionTasks(),
    triage: createFakeTriage(),
    clock: fixedClock(),
    config: { adminEmails: [testAdminEmail], ...config },
  };
  return { ...ports, desk: createTicketDesk(ports) };
}
