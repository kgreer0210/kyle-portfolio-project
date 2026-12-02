/**
 * The ticket desk's ports: the small interfaces it depends on. Each has a
 * production adapter (`production.ts`) and an in-memory fake (`testing.ts`).
 * See GLOSSARY.md ("Client work") for Ticket, Channel and Ticket state.
 */
import type { TicketTriage } from "@/lib/ticketTriage";
import type {
  BillingType,
  TicketCategory,
  TicketChannel,
  TicketMessageVisibility,
  TicketPriority,
  TicketStatus,
  TicketType,
} from "@/types/crm";

export interface DeskTicket {
  id: string;
  /** Human-facing ticket number (`#12`). */
  number: number;
  organizationId: string;
  organizationName: string;
  createdBy: string | null;
  type: TicketType;
  channel: TicketChannel;
  status: TicketStatus;
  priority: TicketPriority;
  category: TicketCategory | null;
  title: string;
  description: string;
  doneAt: string | null;
  lastActivityAt: string;
  aiTriagedAt: string | null;
  createdAt: string;
}

export interface DeskMessage {
  id: string;
  ticketId: string;
  organizationId: string;
  authorId: string | null;
  visibility: TicketMessageVisibility;
  channel: TicketChannel;
  body: string;
  isSystem: boolean;
  /** Provider message ID (email Message-ID), used to ignore retries. */
  externalMessageId: string | null;
  createdAt: string;
}

export interface NewTicket {
  organizationId: string;
  createdBy: string | null;
  type: TicketType;
  channel: TicketChannel;
  priority: TicketPriority;
  category: TicketCategory | null;
  title: string;
  description: string;
  createdAt: string;
}

export interface NewMessage {
  ticketId: string;
  organizationId: string;
  authorId: string | null;
  visibility: TicketMessageVisibility;
  channel: TicketChannel;
  body: string;
  isSystem: boolean;
  externalMessageId?: string | null;
  createdAt: string;
}

export type TicketPatch = Partial<
  Pick<
    DeskTicket,
    "status" | "priority" | "category" | "doneAt" | "lastActivityAt" | "aiTriagedAt"
  >
>;

export interface AttachFilesInput {
  ticketId: string;
  organizationId: string;
  uploadedBy: string;
  visibility: TicketMessageVisibility;
  files: File[];
  messageId?: string;
}

/** A client contact matched by a saved mobile number (Client setup). */
export interface TextContact {
  organizationId: string;
  organizationName: string;
  billingType: BillingType | null;
  contactName: string;
  phoneE164: string;
}

/** An inbound text's provider record, claimed before the desk acts on it. */
export interface InboundTextClaim {
  /** Provider message ID (Twilio MessageSid). Admin-only. */
  providerMessageId: string;
  fromNumber: string;
  receivedAt: string;
}

/** Tickets, their messages and attachments, and who to tell about them. */
export interface TicketStore {
  createTicket(input: NewTicket): Promise<DeskTicket>;
  getTicket(ticketId: string): Promise<DeskTicket | null>;
  /**
   * Save a message. A repeated `externalMessageId` is not saved again;
   * the existing message comes back with `duplicate: true`.
   */
  addMessage(input: NewMessage): Promise<{ message: DeskMessage; duplicate: boolean }>;
  attachFiles(input: AttachFilesInput): Promise<void>;
  /**
   * Apply a patch. With `expectedStatus`, only applies if the Ticket is still
   * in that state (so a race can't apply a change twice); returns whether
   * the patch was applied.
   */
  updateTicket(
    ticketId: string,
    patch: TicketPatch,
    options?: { expectedStatus?: TicketStatus },
  ): Promise<boolean>;
  /** Email addresses of everyone in the client organization. */
  listOrganizationMemberEmails(organizationId: string): Promise<string[]>;

  /** The client contact a mobile number (E.164) is saved to, if any. */
  findContactByPhone(phoneE164: string): Promise<TextContact | null>;
  /** The organization's Ticket with the most recent activity, any state. */
  findLatestTicket(organizationId: string): Promise<DeskTicket | null>;
  /**
   * Record an inbound text's provider message ID. Returns false when it was
   * already recorded, so a retried webhook is ignored.
   */
  claimInboundText(claim: InboundTextClaim): Promise<boolean>;
  /** Link a claimed inbound text to the Ticket it opened or joined. */
  linkInboundText(providerMessageId: string, ticketId: string): Promise<void>;
  /** Forget a claim whose processing failed, so the provider's retry can succeed. */
  releaseInboundText(providerMessageId: string): Promise<void>;
  /** The number that most recently texted about this Ticket, for SMS replies. */
  findTextNumberForTicket(ticketId: string): Promise<string | null>;

  /** Whether the number texted STOP (and not START since). Admin-only data. */
  isTextOptedOut(phoneE164: string): Promise<boolean>;
  /** Record STOP (`optedOut: true`) or START (`optedOut: false`) from a number. */
  setTextOptOut(phoneE164: string, optedOut: boolean, at: string): Promise<void>;
  /**
   * Record that a saved contact number got its Client setup welcome text.
   * Returns false when it already had one, so it is sent once per number.
   */
  claimWelcomeText(phoneE164: string, at: string): Promise<boolean>;
  /** Forget a welcome claim whose text was not sent, so a later save retries. */
  releaseWelcomeText(phoneE164: string): Promise<void>;
  // Notion sync (#166). Admin-only data: never shown to clients.

  /** The organization's Notion Client page ID, if Kyle linked one. */
  getOrganizationNotionClient(organizationId: string): Promise<string | null>;
  getTicketNotionTask(ticketId: string): Promise<TicketNotionTask | null>;
  /** Record a Ticket's new Notion task. A Ticket has at most one. */
  saveTicketNotionTask(input: TicketNotionTask & { organizationId: string }): Promise<void>;
  /**
   * Record the Notion Status the desk last saw or set. With
   * `expectedStatus`, only applies if the stored status still matches.
   */
  setTicketNotionTaskStatus(
    ticketId: string,
    status: NotionTaskStatus,
    options?: { expectedStatus?: NotionTaskStatus },
  ): Promise<boolean>;
  /** Notion tasks whose Ticket isn't Done: the ones the sync watches. */
  listNotionTasksForUnfinishedTickets(): Promise<TicketNotionTask[]>;
}

/** A Ticket's Notion task and the Status the desk last saw or set on it. */
export interface TicketNotionTask {
  ticketId: string;
  taskId: string;
  status: NotionTaskStatus;
}

export interface TriageEmailSummary {
  summary: string;
  appliedPriority: TicketPriority;
  appliedCategory: TicketCategory | null;
  missingInfo: string[];
  clarifyingQuestions: string[];
  workScope: string;
  billingAssessment: string;
  likelyOutOfScope: boolean | null;
}

/** Every email the desk sends. The adapter renders it; the desk picks who gets it. */
export type DeskEmail =
  | {
      kind: "ticket_created";
      to: string[];
      ticket: DeskTicket;
      createdByEmail: string;
      triage: TriageEmailSummary | null;
    }
  | {
      kind: "reply";
      audience: "admin" | "client";
      to: string[];
      ticket: DeskTicket;
      authorEmail: string;
      body: string;
    }
  | { kind: "done"; to: string[]; ticket: DeskTicket };

export interface Mailer {
  send(email: DeskEmail): Promise<void>;
}

export interface SmsGateway {
  /**
   * Send a text from the Business number. `providerMessageId` is null when
   * nothing was sent (the gateway is disabled until A2P approval).
   */
  send(message: { to: string; body: string }): Promise<{ providerMessageId: string | null }>;
}

export type NotionTaskStatus = "To do" | "Done";

/**
 * Tasks in the KYGR Solutions HQ Tasks database (ADR-0001). Errors thrown
 * here must not carry Ticket content; the desk logs them as-is.
 */
export interface NotionTasks {
  /** Returns null when Notion sync is switched off. */
  createTask(input: {
    ticket: DeskTicket;
    triageSummary: string | null;
    /** The organization's Notion Client page, for the Client relation. */
    clientPageId: string | null;
  }): Promise<{ taskId: string } | null>;
  setTaskStatus(taskId: string, status: NotionTaskStatus): Promise<void>;
  /**
   * The task's current Status name ("To do", "Doing", "Done", …), or null
   * if the task is gone or sync is switched off.
   */
  getTaskStatus(taskId: string): Promise<string | null>;
}

export interface TriageRequest {
  ticket: DeskTicket;
  billingType: BillingType | null;
  attachmentNames: string[];
}

export interface TriageAnalysis {
  triage: TicketTriage;
  /** Scope the model judged against, when the adapter could supply one. */
  hasScope: boolean;
}

/** Analyze a new Ticket. May return null or throw; the desk tolerates both. */
export interface Triage {
  analyze(request: TriageRequest): Promise<TriageAnalysis | null>;
}

export interface Clock {
  now(): Date;
}

export interface DeskConfig {
  /** Kyle's notification addresses (CONTACT_EMAIL / CRM_ADMIN_EMAILS). */
  adminEmails: string[];
}

export interface DeskPorts {
  store: TicketStore;
  mailer: Mailer;
  sms: SmsGateway;
  notion: NotionTasks;
  triage: Triage;
  clock: Clock;
  config: DeskConfig;
}
