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
  InboundTextClaim,
  Mailer,
  NewMessage,
  NewTicket,
  NotionTasks,
  NotionTaskStatus,
  RelayAlert,
  RelayReplyClaim,
  RelayReplyOutcome,
  SmsGateway,
  TicketNotionTask,
  TicketPatch,
  TextContact,
  TicketStore,
  Triage,
  TriageAnalysis,
  TriageRequest,
  UnmatchedText,
  TextKeywordConsent,
} from "@/lib/ticketDesk/ports";
import type { TicketTriage } from "@/lib/ticketTriage";
import type { BillingType } from "@/types/crm";

export interface FakeOrganization {
  id: string;
  name: string;
  billingType?: BillingType | null;
  memberEmails?: string[];
  /** The organization's Notion Client page ID (admin-only). */
  notionClientPageId?: string | null;
}

export interface FakeContactPhone {
  organizationId: string;
  contactName: string;
  phoneE164: string;
  /** Client setup's texting switch for the number; on unless set false. */
  textingEnabled?: boolean;
}

export interface InMemoryTicketStore extends TicketStore {
  readonly organizations: Map<string, FakeOrganization>;
  readonly contactPhones: FakeContactPhone[];
  /** The Relay alert log: every alert texted to Kyle's phone. */
  readonly relayAlerts: RelayAlert[];
  /** The Relay reply log: every text from Kyle's phone and what became of it. */
  readonly relayReplies: Array<RelayReplyClaim & Partial<RelayReplyOutcome>>;
  /** Kyle's admin profile, the author of his Relay replies; null to remove it. */
  adminAuthor: { id: string; email: string } | null;
  /** Claimed inbound texts, with the Ticket each was linked to. */
  readonly inboundTexts: Array<InboundTextClaim & { ticketId: string | null }>;
  /** Keyword rows in the consent and opt-out record (`sms_consents`), oldest first. */
  readonly smsConsents: TextKeywordConsent[];
  /** Contact numbers that got their Client setup welcome text, with when. */
  readonly welcomeTexts: Map<string, string>;
  readonly tickets: Map<string, DeskTicket>;
  readonly messages: DeskMessage[];
  readonly attachments: Array<Omit<AttachFilesInput, "files"> & { fileNames: string[] }>;
  /** Each Ticket's Notion task, by Ticket ID. */
  readonly notionTasks: Map<string, TicketNotionTask>;
  /** Unmatched texts (admin-only), oldest first. */
  readonly unmatchedTexts: UnmatchedText[];
  addOrganization(organization: FakeOrganization): FakeOrganization;
  /** Save a contact's mobile number, as Client setup does. */
  addContactPhone(phone: FakeContactPhone): FakeContactPhone;
  /** Seed an existing Ticket; unspecified fields get sensible defaults. */
  seedTicket(ticket: Partial<DeskTicket> & { organizationId: string }): DeskTicket;
  messagesFor(ticketId: string): DeskMessage[];
}

export function createInMemoryTicketStore(): InMemoryTicketStore {
  const organizations = new Map<string, FakeOrganization>();
  const contactPhones: FakeContactPhone[] = [];
  const inboundTexts: InMemoryTicketStore["inboundTexts"] = [];
  const relayAlerts: RelayAlert[] = [];
  const relayReplies: InMemoryTicketStore["relayReplies"] = [];
  const smsConsents: TextKeywordConsent[] = [];
  const welcomeTexts = new Map<string, string>();
  const tickets = new Map<string, DeskTicket>();
  const messages: DeskMessage[] = [];
  const attachments: InMemoryTicketStore["attachments"] = [];
  const notionTasks = new Map<string, TicketNotionTask>();
  const unmatchedTexts: UnmatchedText[] = [];
  let ticketSeq = 0;
  let unmatchedSeq = 0;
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
    contactPhones,
    inboundTexts,
    relayAlerts,
    relayReplies,
    adminAuthor: { id: "admin-1", email: testAdminEmail },
    smsConsents,
    welcomeTexts,
    tickets,
    messages,
    attachments,
    notionTasks,
    unmatchedTexts,

    addOrganization(organization) {
      organizations.set(organization.id, organization);
      return organization;
    },

    addContactPhone(phone) {
      contactPhones.push(phone);
      return phone;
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

    async findContactByPhone(phoneE164): Promise<TextContact | null> {
      const phone = contactPhones.find((entry) => entry.phoneE164 === phoneE164);
      if (!phone) return null;
      const organization = organizations.get(phone.organizationId);
      return {
        organizationId: phone.organizationId,
        organizationName: organizationName(phone.organizationId),
        billingType: organization?.billingType ?? null,
        contactName: phone.contactName,
        phoneE164: phone.phoneE164,
      };
    },

    async findLatestTicket(organizationId) {
      const latest = [...tickets.values()]
        .filter((ticket) => ticket.organizationId === organizationId)
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
      return latest ? { ...latest } : null;
    },

    async claimInboundText(claim) {
      if (inboundTexts.some((entry) => entry.providerMessageId === claim.providerMessageId)) {
        return false;
      }
      inboundTexts.push({ ...claim, ticketId: null });
      return true;
    },

    async linkInboundText(providerMessageId, ticketId) {
      const entry = inboundTexts.find((text) => text.providerMessageId === providerMessageId);
      if (entry) entry.ticketId = ticketId;
    },

    async releaseInboundText(providerMessageId) {
      const index = inboundTexts.findIndex((text) => text.providerMessageId === providerMessageId);
      if (index >= 0) inboundTexts.splice(index, 1);
    },

    async findTextNumberForTicket(ticketId) {
      // Latest received wins; among equal times, the one recorded last.
      let latest: (typeof inboundTexts)[number] | null = null;
      for (const text of inboundTexts) {
        if (text.ticketId !== ticketId) continue;
        if (!latest || text.receivedAt >= latest.receivedAt) latest = text;
      }
      return latest?.fromNumber ?? null;
    },

    async isTextOptedOut(phoneE164) {
      // sms_is_opted_out: the latest keyword row decides; on a tie, STOP wins.
      let latest: TextKeywordConsent | null = null;
      for (const row of smsConsents) {
        if (row.phoneE164 !== phoneE164) continue;
        if (
          !latest ||
          row.occurredAt > latest.occurredAt ||
          (row.occurredAt === latest.occurredAt && !row.consent)
        ) {
          latest = row;
        }
      }
      return latest ? !latest.consent : false;
    },

    async isTextingDisabled(phoneE164) {
      return contactPhones.some(
        (entry) => entry.phoneE164 === phoneE164 && entry.textingEnabled === false,
      );
    },

    async recordTextKeywordConsent(event) {
      smsConsents.push({ ...event });
    },

    async claimWelcomeText(phoneE164, at) {
      if (welcomeTexts.has(phoneE164)) return false;
      welcomeTexts.set(phoneE164, at);
      return true;
    },

    async releaseWelcomeText(phoneE164) {
      welcomeTexts.delete(phoneE164);
    },

    async getOrganizationNotionClient(organizationId) {
      return organizations.get(organizationId)?.notionClientPageId ?? null;
    },

    async getTicketNotionTask(ticketId) {
      const task = notionTasks.get(ticketId);
      return task ? { ...task } : null;
    },

    async saveTicketNotionTask({ ticketId, taskId, status }) {
      // Mirrors the unique Ticket key: a Ticket has at most one task.
      if (notionTasks.has(ticketId)) throw new Error("Ticket already has a Notion task");
      notionTasks.set(ticketId, { ticketId, taskId, status });
    },

    async setTicketNotionTaskStatus(ticketId, status, options) {
      const task = notionTasks.get(ticketId);
      if (!task) return false;
      if (options?.expectedStatus && task.status !== options.expectedStatus) return false;
      notionTasks.set(ticketId, { ...task, status });
      return true;
    },

    async listNotionTasksForUnfinishedTickets() {
      return [...notionTasks.values()]
        .filter((task) => tickets.get(task.ticketId)?.status !== "done")
        .map((task) => ({ ...task }));
    },

    async recordRelayAlert(alert) {
      relayAlerts.push({ ...alert });
    },

    async findLatestRelayAlert({ since, ticketId }) {
      // Latest sent wins; among equal times, the one recorded last.
      let latest: RelayAlert | null = null;
      for (const alert of relayAlerts) {
        if (alert.sentAt < since) continue;
        if (ticketId !== undefined && alert.ticketId !== ticketId) continue;
        if (!latest || alert.sentAt >= latest.sentAt) latest = alert;
      }
      return latest ? { ...latest } : null;
    },

    async findTicketByNumber(number) {
      const ticket = [...tickets.values()].find((entry) => entry.number === number);
      return ticket ? { ...ticket } : null;
    },

    async findAdminAuthor() {
      return this.adminAuthor ? { ...this.adminAuthor } : null;
    },

    async findLatestJoinedText(ticketId) {
      const message = messages
        .filter(
          (entry) =>
            entry.ticketId === ticketId &&
            entry.channel === "text" &&
            entry.authorId === null &&
            !entry.isSystem &&
            entry.visibility === "public",
        )
        .at(-1);
      const inbound = inboundTexts.filter((entry) => entry.ticketId === ticketId).at(-1);
      if (!message || !inbound) return null;
      return {
        messageId: message.id,
        body: message.body,
        providerMessageId: inbound.providerMessageId,
        fromNumber: inbound.fromNumber,
      };
    },

    async claimRelayReply(claim) {
      if (relayReplies.some((entry) => entry.providerMessageId === claim.providerMessageId)) {
        return false;
      }
      relayReplies.push({ ...claim });
      return true;
    },

    async finishRelayReply(providerMessageId, outcome) {
      const entry = relayReplies.find((reply) => reply.providerMessageId === providerMessageId);
      if (entry) Object.assign(entry, outcome);
    },

    async releaseRelayReply(providerMessageId) {
      const index = relayReplies.findIndex((reply) => reply.providerMessageId === providerMessageId);
      if (index >= 0) relayReplies.splice(index, 1);
    },

    async recordUnmatchedText(input) {
      // Mirrors the unique provider message ID.
      if (unmatchedTexts.some((entry) => entry.providerMessageId === input.providerMessageId)) {
        throw new Error("Unmatched text already recorded");
      }
      unmatchedSeq += 1;
      const entry: UnmatchedText = {
        id: `unmatched-${unmatchedSeq}`,
        ...input,
        outcome: "pending",
        organizationId: null,
        ticketId: null,
        resolvedAt: null,
      };
      unmatchedTexts.push(entry);
      return { ...entry };
    },

    async getUnmatchedText(id) {
      const entry = unmatchedTexts.find((text) => text.id === id);
      return entry ? { ...entry } : null;
    },

    async listPendingUnmatchedTexts(fromNumber) {
      return unmatchedTexts
        .filter((entry) => entry.fromNumber === fromNumber && entry.outcome === "pending")
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
        .map((entry) => ({ ...entry }));
    },

    async updateUnmatchedText(id, patch, { expectedOutcome }) {
      const entry = unmatchedTexts.find((text) => text.id === id);
      if (!entry || entry.outcome !== expectedOutcome) return false;
      Object.assign(entry, patch);
      return true;
    },

    async saveContactPhone(phone) {
      // Mirrors the global unique number.
      if (contactPhones.some((entry) => entry.phoneE164 === phone.phoneE164)) return false;
      contactPhones.push({ ...phone });
      return true;
    },
  };
}

export interface RecordingMailer extends Mailer {
  readonly sent: DeskEmail[];
  /** Emails of one kind. */
  sentOf(kind: DeskEmail["kind"]): DeskEmail[];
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
    sentOf(kind) {
      return sent.filter((email) => email.kind === kind);
    },
  };
}

export interface RecordingSmsGateway extends SmsGateway {
  readonly sent: Array<{ to: string; body: string }>;
  /** Make every send fail, to prove SMS failures never block the desk. */
  failing: boolean;
  /** Act like the gateway before A2P approval: log, send nothing. */
  disabled: boolean;
}

export function createRecordingSmsGateway(): RecordingSmsGateway {
  const sent: Array<{ to: string; body: string }> = [];
  const fake: RecordingSmsGateway = {
    sent,
    failing: false,
    disabled: false,
    async send(message) {
      if (fake.failing) throw new Error("Twilio is down");
      if (fake.disabled) return { providerMessageId: null };
      sent.push(message);
      return { providerMessageId: `SM${sent.length}` };
    },
  };
  return fake;
}

export interface FakeNotionTask {
  ticketId: string;
  title: string;
  /** Any Status name: the desk sets "To do" and "Done"; Kyle may pick others. */
  status: string;
  clientPageId: string | null;
  triageSummary: string | null;
}

export interface FakeNotionTasks extends NotionTasks {
  /** The HQ Tasks database, by task ID. */
  readonly tasks: Map<string, FakeNotionTask>;
  /** Make every call fail, to prove Notion failures never block the desk. */
  failing: boolean;
  /** Kyle changes a task's Status in Notion. */
  setStatusInNotion(taskId: string, status: string): void;
  /** The task for a Ticket, if one exists. */
  taskFor(ticketId: string): (FakeNotionTask & { taskId: string }) | null;
}

export function createFakeNotionTasks(): FakeNotionTasks {
  const tasks: FakeNotionTasks["tasks"] = new Map();
  let taskSeq = 0;
  const fake: FakeNotionTasks = {
    tasks,
    failing: false,
    async createTask({ ticket, triageSummary, clientPageId }) {
      if (fake.failing) throw new Error("Notion is down");
      taskSeq += 1;
      const taskId = `notion-task-${taskSeq}`;
      tasks.set(taskId, {
        ticketId: ticket.id,
        title: ticket.title,
        status: "To do",
        clientPageId,
        triageSummary,
      });
      return { taskId };
    },
    async setTaskStatus(taskId, status: NotionTaskStatus) {
      if (fake.failing) throw new Error("Notion is down");
      const task = tasks.get(taskId);
      if (task) tasks.set(taskId, { ...task, status });
    },
    async getTaskStatus(taskId) {
      if (fake.failing) throw new Error("Notion is down");
      return tasks.get(taskId)?.status ?? null;
    },
    setStatusInNotion(taskId, status) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`No Notion task ${taskId}`);
      tasks.set(taskId, { ...task, status });
    },
    taskFor(ticketId) {
      for (const [taskId, task] of tasks) {
        if (task.ticketId === ticketId) return { taskId, ...task };
      }
      return null;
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
/** Kyle's personal phone in tests: Relay alerts go here, Relay replies come from here. */
export const testKylePhone = "+14785550199";

/** A desk wired to fresh fakes, plus the fakes for seeding and assertions. */
export function createTestDesk(config: Partial<DeskConfig> = {}) {
  const ports = {
    store: createInMemoryTicketStore(),
    mailer: createRecordingMailer(),
    sms: createRecordingSmsGateway(),
    notion: createFakeNotionTasks(),
    triage: createFakeTriage(),
    clock: fixedClock(),
    config: { adminEmails: [testAdminEmail], kylePersonalPhone: testKylePhone, ...config },
  };
  return { ...ports, desk: createTicketDesk(ports) };
}
