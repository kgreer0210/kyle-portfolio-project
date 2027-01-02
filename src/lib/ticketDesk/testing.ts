/**
 * In-memory fakes for every ticket desk port. These are shared test fixtures:
 * desk tests seed a starting state, fire an event, and assert on what the
 * fakes hold afterwards (Ticket state, emails sent and to whom, texts,
 * Notion tasks), never on which port method was called.
 *
 * Later tickets extend these fakes (contacts and numbers, Relay alert log,
 * Notion links) rather than writing their own.
 */
import { dedupeEmails } from "@/lib/emailAddresses";
import { SafeOperationError } from "@/lib/safeError";
import { createTicketDesk } from "@/lib/ticketDesk/desk";
import type {
  AttachFilesInput,
  Clock,
  ClaimSendState,
  ConversationMessage,
  SeenTexts,
  TextDeliveryStatus,
  DeliveryStatus,
  DeskConfig,
  EmailAudience,
  NewDelivery,
  DeskEmail,
  DeskMessage,
  DeskTicket,
  InboundTextClaim,
  Mailer,
  NewMessage,
  NewTicket,
  NotionTasks,
  NotionTaskStatus,
  OutboundSms,
  RelayAlert,
  SmsGateway,
  TicketFollowUp,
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
import { messagesClient, statusAfterReply, textDeliveryAdvances } from "@/lib/ticketDesk/rules";
import type { TicketTriage } from "@/lib/ticketTriage";
import type { BillingType } from "@/types/crm";

export interface FakeOrganization {
  id: string;
  name: string;
  billingType?: BillingType | null;
  memberEmails?: string[];
  /** Client setup's primary contact email; a client need not be invited. */
  primaryContactEmail?: string | null;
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

export type FakeDelivery = Omit<NewDelivery, "status" | "at"> & {
  id: string;
  status: DeliveryStatus;
  attempt: number;
  createdAt: string;
  updatedAt: string;
};

export interface InMemoryTicketStore extends TicketStore {
  readonly organizations: Map<string, FakeOrganization>;
  readonly contactPhones: FakeContactPhone[];
  /** The Relay alert log: every alert texted to Kyle's phone. */
  readonly relayAlerts: RelayAlert[];
  /**
   * Claimed inbound texts, with the Ticket and client message each was
   * linked to, whether it opened that Ticket, and the conversation message
   * it became. A text from Kyle's phone is claimed and linked to nothing.
   */
  readonly inboundTexts: Array<
    InboundTextClaim & {
      ticketId: string | null;
      messageId: string | null;
      opensTicket: boolean;
      conversationMessageId?: string | null;
    }
  >;
  /** Every text in every client's text conversation (the Inbox), oldest first. */
  readonly conversationMessages: ConversationMessage[];
  /** One client's text conversation, oldest first. */
  conversationFor(organizationId: string): ConversationMessage[];
  /**
   * Make the next text intake (a client text, a keyword, an Unmatched
   * text, or a text from Kyle's phone) fail after its claim is written, as
   * an interrupted transaction would: the whole write rolls back and the
   * call throws.
   */
  interruptNextIntake: boolean;
  /**
   * Make the next Unmatched assignment commit and then
   * throw, as when the database committed but its response was lost.
   */
  loseNextCommitResponse: boolean;
  /**
   * Make the opt-out lookup before a send fail, as a lost database
   * connection would (including a quick reply's or Try again's re-check).
   */
  failOptOutLookup: boolean;
  /**
   * Runs at the start of a quick reply's or Try again's re-check (right
   * before the send), as other requests would between the claim and it.
   */
  beforeConversationTextCheck: (() => Promise<void> | void) | null;
  /**
   * Whether a quick reply or Try again to the number is going out right
   * now (its claim re-checked and not yet finished):
   * Client setup can't remove it or turn its texting off.
   */
  textReservedFor(phoneE164: string): boolean;
  /** Make the next follow-up claim fail, as a lost database connection would. */
  failNextFollowUpClaim: boolean;
  /** Every text the desk authorized to a client (`outbound_client_texts`). */
  readonly outboundTexts: Array<{
    id: string;
    ticketId: string;
    organizationId: string;
    to: string;
    kind: "reply" | "done";
    providerMessageId: string | null;
    outcome: "authorized" | "sending" | "revoked" | "sent" | "not_sent";
  }>;
  /** Each new Ticket's follow-up (`ticket_follow_ups`), by Ticket ID. */
  readonly followUps: Map<string, TicketFollowUp & { claimed: boolean; done: boolean }>;
  /** Let every live follow-up claim's lease run out (a crashed request). */
  expireFollowUpClaims(): void;
  /**
   * Seed a Ticket's unfinished follow-up (`ticket_follow_ups`), as an
   * assignment from before the Inbox left it: unclaimed and not done.
   */
  seedTicketFollowUp(ticketId: string, followUp?: { welcomePhone?: string | null }): void;
  /** Seed a keyword row in `sms_consents`, as an earlier STOP or START would. */
  recordTextKeywordConsent(event: TextKeywordConsent): Promise<void>;
  /** Keyword rows in the consent and opt-out record (`sms_consents`), oldest first. */
  readonly smsConsents: TextKeywordConsent[];
  /** Seed a `web_form` row in `sms_consents`, as an /sms submission would. */
  seedWebFormConsent(phoneE164: string, consent?: boolean): void;
  /** Make the SMS consent lookup before a welcome text fail. */
  failConsentLookup: boolean;
  /** Contact numbers that got their Client setup welcome text, with when. */
  readonly welcomeTexts: Map<string, string>;
  /** Delivery outcomes of replies and Done notices (`ticket_deliveries`), oldest first. */
  readonly deliveries: FakeDelivery[];
  /** Make the client email recipient lookup fail, as a lost database connection would. */
  failClientEmailLookup: boolean;
  /** Make the lookup of a reply's stored attachments fail. */
  failAttachmentLookup: boolean;
  /** Make recording a delivery outcome fail. */
  failDeliveryRecord: boolean;
  readonly tickets: Map<string, DeskTicket>;
  readonly messages: DeskMessage[];
  readonly attachments: Array<Omit<AttachFilesInput, "files"> & { fileNames: string[] }>;
  /** Each Ticket's Notion task, by Ticket ID. */
  readonly notionTasks: Map<string, TicketNotionTask>;
  /** Each Ticket's Notion task create claim (`ticket_notion_task_creates`), by Ticket ID. */
  readonly notionTaskCreates: Map<string, { attemptedAt: string; taskId: string | null; uncertainAt: string | null }>;
  /** Let every live Notion reset claim's lease run out (a crashed holder). */
  expireNotionResetClaims(): void;
  /** Unmatched texts (admin-only), oldest first. */
  readonly unmatchedTexts: UnmatchedText[];
  addOrganization(organization: FakeOrganization): FakeOrganization;
  /** Save a contact's mobile number, as Client setup does. */
  addContactPhone(phone: FakeContactPhone): FakeContactPhone;
  /** Remove a saved number, as an admin's Client setup save would. */
  removeContactPhone(phoneE164: string): void;
  /** Seed an existing Ticket; unspecified fields get sensible defaults. */
  seedTicket(ticket: Partial<DeskTicket> & { organizationId: string }): DeskTicket;
  /**
   * Seed an Open Text Ticket opened from a client's text (as a converted
   * Pending text would be): the text's claim links the number to it, so
   * Kyle's replies and the Done notice are texted back to `fromNumber`.
   */
  seedTextTicket(
    ticket: Partial<DeskTicket> & { organizationId: string; fromNumber: string },
  ): DeskTicket;
  messagesFor(ticketId: string): DeskMessage[];
}

export function createInMemoryTicketStore(): InMemoryTicketStore {
  const organizations = new Map<string, FakeOrganization>();
  const deliveries: FakeDelivery[] = [];
  const contactPhones: FakeContactPhone[] = [];
  const inboundTexts: InMemoryTicketStore["inboundTexts"] = [];
  const relayAlerts: RelayAlert[] = [];
  const smsConsents: TextKeywordConsent[] = [];
  const webFormConsents: Array<{ phoneE164: string; consent: boolean }> = [];
  const welcomeTexts = new Map<string, string>();
  const inboundEmailAlerts = new Set<string>();
  const tickets = new Map<string, DeskTicket>();
  const messages: DeskMessage[] = [];
  const attachments: InMemoryTicketStore["attachments"] = [];
  const notionTasks = new Map<string, TicketNotionTask>();
  const notionTaskCreates: InMemoryTicketStore["notionTaskCreates"] = new Map();
  // Relay alerts by ID, and the ones still pending (sent or being sent, outcome unrecorded).
  const alertsById = new Map<string, RelayAlert>();
  const pendingAlerts = new Set<RelayAlert>();
  let alertSeq = 0;
  const unmatchedTexts: UnmatchedText[] = [];
  const outboundTexts: InMemoryTicketStore["outboundTexts"] = [];
  const followUps: InMemoryTicketStore["followUps"] = new Map();
  const conversations = new Map<string, string>();
  const conversationMessages: ConversationMessage[] = [];
  let conversationSeq = 0;
  let pendingGroupSeq = 0;
  // Quick replies by request ID (text_conversation_messages.request_id).
  const replyRequests = new Map<string, string>();
  /** The Pending texts each claimed reply answers once sent: those pending at its claim. */
  const replyAnswers = new Map<string, string[]>();
  /** Claimed quick replies and retries whose outcome was recorded. */
  const finishedClaims = new Set<string>();
  /** Re-checked claims going out now, with their number (the reservation; the 60-second expiry isn't modeled). */
  const reservations = new Map<string, string>();
  /** Delivery statuses Twilio posted before the desk saved their MessageSid. */
  const earlyDeliveries = new Map<
    string,
    { status: TextDeliveryStatus; errorCode: string | null; at: string; stagedAt: string }
  >();
  /** Apply a status Twilio posted before the SID was saved, forward only. */
  const applyEarlyDelivery = (row: ConversationMessage) => {
    const early = row.providerMessageId ? earlyDeliveries.get(row.providerMessageId) : undefined;
    if (!early || !row.providerMessageId) return;
    earlyDeliveries.delete(row.providerMessageId);
    const current = row.deliveryStatus === "email_fallback" ? null : row.deliveryStatus;
    if (!textDeliveryAdvances(current, early.status)) return;
    Object.assign(row, { deliveryStatus: early.status, deliveryStatusAt: early.at, deliveryErrorCode: early.errorCode });
  };
  /** What became of an earlier claim of the same request (see `ClaimSendState`). */
  const sendStateOf = (row: ConversationMessage, at: string): ClaimSendState =>
    row.providerMessageId
      ? "sent"
      : !finishedClaims.has(row.id) && Date.parse(row.createdAt) >= Date.parse(at) - 60_000
        ? "in_flight"
        : "unknown";
  const pendingNow = (organizationId: string) =>
    conversationMessages
      .filter((entry) => entry.organizationId === organizationId && entry.pendingState === "pending")
      .map((entry) => entry.id);
  let ticketSeq = 0;
  let unmatchedSeq = 0;
  let messageSeq = 0;
  // Stands in for tickets.updated_at: every write to a Ticket changes it.
  let revisionSeq = 0;
  const nextRevision = () => `rev-${(revisionSeq += 1)}`;
  // Stands in for gen_random_uuid() on ticket_notion_tasks.reset_pending.
  let resetSeq = 0;
  // Tickets whose Notion reset is claimed (reset_claimed_at within the lease).
  const claimedResets = new Set<string>();
  // Tickets reopened again while their reset was claimed (reset_requested_again).
  const resetRequestedAgain = new Set<string>();

  /**
   * A Done Ticket was reopened: in the same fake transaction, mark its
   * Notion task's reset as pending, as the reopen functions do.
   */
  function markNotionResetPending(ticketId: string) {
    // Like desk_mark_notion_task_reset: a live claim keeps its token and
    // the reset is asked for again when its holder finishes.
    if (claimedResets.has(ticketId) && notionTasks.get(ticketId)?.resetPending) {
      resetRequestedAgain.add(ticketId);
      return;
    }
    writeTask(ticketId, { resetPending: `reset-${(resetSeq += 1)}` });
    // A new reopen starts unclaimed (reset_claimed_at = null).
    claimedResets.delete(ticketId);
    resetRequestedAgain.delete(ticketId);
  }

  /**
   * Write a Ticket's task marker like an UPDATE on ticket_notion_tasks:
   * a change to the status or the pending reset bumps its revision.
   */
  function writeTask(ticketId: string, patch: Partial<Pick<TicketNotionTask, "status" | "resetPending">>) {
    const task = notionTasks.get(ticketId);
    if (!task) return;
    const next = { ...task, ...patch };
    const changed = next.status !== task.status || next.resetPending !== task.resetPending;
    notionTasks.set(ticketId, { ...next, revision: changed ? task.revision + 1 : task.revision });
  }

  /**
   * The client's most recently active Open or Waiting-on-client Ticket that
   * isn't Logged: a text joins it.
   */
  function activeTicketOf(organizationId: string): DeskTicket | undefined {
    return [...tickets.values()]
      .filter(
        (ticket) =>
          ticket.organizationId === organizationId &&
          messagesClient(ticket.channel) &&
          (ticket.status === "open" || ticket.status === "waiting_on_client"),
      )
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  }

  /** The client's text conversation ID (one per organization), made on first use. */
  function conversationIdOf(organizationId: string): string {
    let id = conversations.get(organizationId);
    if (!id) {
      id = `conversation-${conversations.size + 1}`;
      conversations.set(organizationId, id);
    }
    return id;
  }

  function insertConversationMessage(
    input: Pick<ConversationMessage, "organizationId" | "direction" | "body" | "createdAt"> &
      Partial<ConversationMessage>,
  ): ConversationMessage {
    conversationSeq += 1;
    const message: ConversationMessage = {
      id: `conversation-message-${conversationSeq}`,
      conversationId: conversationIdOf(input.organizationId),
      fromNumber: null,
      toNumber: null,
      providerMessageId: null,
      deliveryStatus: null,
      deliveryStatusAt: null,
      deliveryErrorCode: null,
      pendingState: null,
      pendingGroupId: null,
      ticketId: null,
      ticketMessageId: null,
      authorId: null,
      retryOfId: null,
      ...input,
    };
    // Kept in received order (the database's `order by created_at, id`): an
    // assigned Unmatched text keeps its received time, so it can land
    // before texts saved earlier.
    const after = conversationMessages.findLastIndex((entry) => entry.createdAt <= message.createdAt);
    conversationMessages.splice(after + 1, 0, message);
    return message;
  }

  /** The number that last texted about a Ticket (latest received; ties: recorded last). */
  function latestTextNumber(ticketId: string): string | null {
    let latest: (typeof inboundTexts)[number] | null = null;
    for (const text of inboundTexts) {
      if (text.ticketId !== ticketId) continue;
      if (!latest || text.receivedAt >= latest.receivedAt) latest = text;
    }
    return latest?.fromNumber ?? null;
  }

  /** sms_is_opted_out: the latest keyword row decides; on a tie, STOP wins. */
  function optedOutNow(phoneE164: string): boolean {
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
  }

  /** A client's pending group: its inbound texts, oldest first. */
  function groupTexts(organizationId: string, pendingGroupId: string): ConversationMessage[] {
    return conversationMessages.filter(
      (entry) =>
        entry.organizationId === organizationId &&
        entry.pendingGroupId === pendingGroupId &&
        entry.direction === "in",
    );
  }

  /** A text Convert or Add to Ticket may still move: pending, answered or archived, in no Ticket. */
  function inNoTicket(entry: ConversationMessage): boolean {
    return (
      entry.ticketId === null &&
      (entry.pendingState === "pending" || entry.pendingState === "answered" || entry.pendingState === "archived")
    );
  }

  /** Like desk_check_seen_texts; the array's order stands in for `(created_at, id)`. */
  function checkSeen(organizationId: string, seen: SeenTexts | null | undefined) {
    const inbound = conversationMessages.filter(
      (entry) => entry.organizationId === organizationId && entry.direction === "in",
    );
    const index = seen ? inbound.findIndex((entry) => entry.id === seen.throughId) : -1;
    const upTo = new Set(inbound.slice(0, index + 1).map((entry) => entry.id));
    const check = index < 0 ? "invalid" : upTo.size === seen?.textCount ? "current" : "changed";
    return { check, saw: (entry: ConversationMessage) => upTo.has(entry.id) };
  }

  /** Whether Convert or Add to Ticket refuses a group for what the page showed. */
  function groupIsStale(organizationId: string, texts: ConversationMessage[], seen: SeenTexts | null | undefined) {
    const { check, saw } = checkSeen(organizationId, seen);
    return check === "invalid" || texts.some((entry) => check === "changed" || !saw(entry));
  }

  /** The Ticket a fully handled group's latest text went to. */
  function latestTicketOf(group: ConversationMessage[]): string {
    const ticketId = group.findLast((entry) => entry.ticketId)?.ticketId;
    if (!ticketId) throw new Error("A handled pending group with no Ticket");
    return ticketId;
  }

  /**
   * Move a group's texts into a Ticket: each becomes a public client
   * message (except `opener`, the new Ticket's description), its claim
   * links to the Ticket, and it is marked `state`.
   */
  function moveIntoTicket(
    texts: ConversationMessage[],
    ticketId: string,
    state: "converted" | "attached",
    opener: ConversationMessage | null,
  ) {
    const ticket = tickets.get(ticketId)!;
    for (const text of texts) {
      const message =
        text === opener
          ? null
          : insertMessage({
              ticketId,
              organizationId: ticket.organizationId,
              authorId: null,
              visibility: "public",
              channel: "text",
              body: text.body,
              isSystem: false,
              createdAt: text.createdAt,
            });
      Object.assign(text, { ticketId, ticketMessageId: message?.id ?? null, pendingState: state });
      const inbound = inboundTexts.find((entry) => entry.conversationMessageId === text.id);
      if (inbound) Object.assign(inbound, { ticketId, messageId: message?.id ?? null, opensTicket: !message });
    }
  }

  /** An assignment committed: the caller loses the response. */
  function maybeLoseResponse() {
    if (store.loseNextCommitResponse) {
      store.loseNextCommitResponse = false;
      throw new Error("Response lost after commit");
    }
  }

  function insertMessage(input: NewMessage): DeskMessage {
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
    return message;
  }

  function patchTicket(ticketId: string, patch: TicketPatch) {
    const ticket = tickets.get(ticketId);
    if (!ticket) throw new Error(`No ticket ${ticketId}`);
    tickets.set(ticketId, { ...ticket, ...patch, revision: nextRevision() });
  }

  /**
   * Claim a MessageSid inside a fake transaction: false when it is already
   * claimed; with `interruptNextIntake`, the claim is rolled back and the
   * call throws, like a transaction that failed after its first insert.
   */
  /** Whether the number is saved to that client right now (the RPCs' re-check). */
  function numberSavedTo(phoneE164: string, organizationId: string): boolean {
    return contactPhones.some(
      (entry) => entry.phoneE164 === phoneE164 && entry.organizationId === organizationId,
    );
  }

  function claimInTransaction(claim: InboundTextClaim, opensTicket = false): boolean {
    if (inboundTexts.some((entry) => entry.providerMessageId === claim.providerMessageId)) {
      return false;
    }
    if (store.interruptNextIntake) {
      store.interruptNextIntake = false;
      throw new Error("Intake interrupted");
    }
    inboundTexts.push({ ...claim, ticketId: null, messageId: null, opensTicket });
    return true;
  }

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
      revision: nextRevision(),
    };
    tickets.set(ticket.id, ticket);
    return { ...ticket };
  }

  const store: InMemoryTicketStore = {
    interruptNextIntake: false,
    loseNextCommitResponse: false,
    failOptOutLookup: false,
    beforeConversationTextCheck: null,
    failNextFollowUpClaim: false,
    deliveries,
    failClientEmailLookup: false,
    failAttachmentLookup: false,
    failDeliveryRecord: false,
    outboundTexts,
    followUps,
    organizations,
    contactPhones,
    inboundTexts,
    relayAlerts,
    smsConsents,
    failConsentLookup: false,
    welcomeTexts,
    tickets,
    messages,
    attachments,
    notionTasks,
    notionTaskCreates,
    unmatchedTexts,
    conversationMessages,

    conversationFor(organizationId) {
      return conversationMessages.filter((message) => message.organizationId === organizationId);
    },

    addOrganization(organization) {
      organizations.set(organization.id, organization);
      return organization;
    },

    addContactPhone(phone) {
      contactPhones.push(phone);
      return phone;
    },

    removeContactPhone(phoneE164) {
      const index = contactPhones.findIndex((entry) => entry.phoneE164 === phoneE164);
      if (index >= 0) contactPhones.splice(index, 1);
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

    seedTicketFollowUp(ticketId, followUp = {}) {
      followUps.set(ticketId, {
        ticketId,
        kind: "assignment",
        welcomePhone: followUp.welcomePhone ?? null,
        claimed: false,
        done: false,
        triage: null,
      });
    },

    seedTextTicket({ fromNumber, ...seed }) {
      const ticket = store.seedTicket({
        channel: "text",
        title: "The contact form is broken again",
        description: "The contact form is broken again",
        ...seed,
      });
      const providerMessageId = `SMseed${ticket.number}`;
      const saved = insertConversationMessage({
        organizationId: ticket.organizationId,
        direction: "in",
        body: ticket.description,
        fromNumber,
        providerMessageId,
        pendingState: "converted",
        pendingGroupId: `pending-group-${(pendingGroupSeq += 1)}`,
        ticketId: ticket.id,
        createdAt: ticket.createdAt,
      });
      inboundTexts.push({
        providerMessageId,
        fromNumber,
        receivedAt: ticket.createdAt,
        ticketId: ticket.id,
        messageId: null,
        opensTicket: true,
        conversationMessageId: saved.id,
      });
      return ticket;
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

    async postTicketReply({ ticketId, authorId, visibility, channel, body, externalMessageId, at, reopens }) {
      // One transaction, like desk_post_ticket_reply: the reopen is decided
      // from the Ticket's state now, not from an earlier read.
      const ticket = tickets.get(ticketId);
      if (!ticket) return null;
      const existing = externalMessageId
        ? messages.find((message) => message.externalMessageId === externalMessageId)
        : undefined;
      if (existing) {
        return { messageId: existing.id, duplicate: true, previousStatus: ticket.status, reopened: false };
      }
      const message = insertMessage({
        ticketId,
        organizationId: ticket.organizationId,
        authorId,
        visibility,
        channel,
        body,
        isSystem: false,
        externalMessageId,
        createdAt: at,
      });
      const reopen = reopens ? statusAfterReply(ticket.status) : null;
      patchTicket(ticketId, { lastActivityAt: at, ...(reopen ?? {}) });
      if (reopen && ticket.status === "done") markNotionResetPending(ticketId);
      return { messageId: message.id, duplicate: false, previousStatus: ticket.status, reopened: Boolean(reopen) };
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
      return { message: { ...insertMessage(input) }, duplicate: false };
    },

    async attachFiles({ files, ...rest }) {
      attachments.push({ ...rest, fileNames: files.map((file) => file.name) });
    },

    async listReplyAttachmentNames({ ticketId, organizationId, messageId }) {
      if (store.failAttachmentLookup) throw new Error("connection to the database lost");
      const authorId = messages.find((message) => message.id === messageId)?.authorId;
      return attachments
        .filter(
          (row) =>
            row.ticketId === ticketId &&
            row.organizationId === organizationId &&
            row.messageId === messageId &&
            row.visibility === "public" &&
            row.uploadedBy === authorId,
        )
        .flatMap((row) => row.fileNames);
    },

    async updateTicket(ticketId, patch: TicketPatch, options) {
      const ticket = tickets.get(ticketId);
      if (!ticket) return false;
      if (options?.expectedStatus && ticket.status !== options.expectedStatus) {
        return false;
      }
      if (options?.expectedRevision && ticket.revision !== options.expectedRevision) {
        return false;
      }
      patchTicket(ticketId, patch);
      return true;
    },

    async listClientEmails(organizationId) {
      if (store.failClientEmailLookup) throw new Error("connection to the database lost");
      const organization = organizations.get(organizationId);
      const portalMembers = dedupeEmails(organization?.memberEmails ?? []);
      const members = new Set(portalMembers.map((email) => email.toLowerCase()));
      const primary = organization?.primaryContactEmail?.trim();
      return {
        portalMembers,
        directContacts: primary && !members.has(primary.toLowerCase()) ? [primary] : [],
      };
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

    async receiveClientTextIntake({ claim, organizationId, toNumber, body }) {
      // One transaction, like desk_receive_client_text: all or nothing.
      if (inboundTexts.some((entry) => entry.providerMessageId === claim.providerMessageId)) {
        return { status: "duplicate" as const };
      }
      // The number must still be saved to that client (it may have been
      // removed or moved since the desk's lookup).
      if (!numberSavedTo(claim.fromNumber, organizationId)) return { status: "rerouted" as const };
      if (!claimInTransaction(claim)) return { status: "duplicate" as const };
      const inbound = inboundTexts[inboundTexts.length - 1];
      const text = {
        organizationId,
        direction: "in" as const,
        body,
        fromNumber: claim.fromNumber,
        toNumber,
        providerMessageId: claim.providerMessageId,
        createdAt: claim.receivedAt,
      };

      // Decided here, under the client's intake lock: never from an earlier read.
      const ticket = activeTicketOf(organizationId);
      if (ticket) {
        const message = insertMessage({
          ticketId: ticket.id,
          organizationId,
          authorId: null,
          visibility: "public",
          channel: "text",
          body,
          isSystem: false,
          createdAt: claim.receivedAt,
        });
        const saved = insertConversationMessage({ ...text, ticketId: ticket.id, ticketMessageId: message.id });
        Object.assign(inbound, { ticketId: ticket.id, messageId: message.id, conversationMessageId: saved.id });
        patchTicket(ticket.id, {
          lastActivityAt: claim.receivedAt,
          ...(statusAfterReply(ticket.status) ?? {}),
        });
        return {
          status: "joined" as const,
          ticket: { ...ticket },
          previousStatus: ticket.status,
          messageId: message.id,
          conversationMessageId: saved.id,
        };
      }

      const group = conversationMessages.find(
        (entry) => entry.organizationId === organizationId && entry.pendingState === "pending",
      )?.pendingGroupId;
      const pendingGroupId = group ?? `pending-group-${(pendingGroupSeq += 1)}`;
      const saved = insertConversationMessage({ ...text, pendingState: "pending", pendingGroupId });
      inbound.conversationMessageId = saved.id;
      return { status: "pending" as const, conversationMessageId: saved.id, pendingGroupId };
    },

    async recordTextKeyword({ claim, consent }) {
      // One transaction, like desk_record_text_keyword.
      if (!claimInTransaction(claim)) return false;
      if (consent) {
        smsConsents.push({ phoneE164: claim.fromNumber, occurredAt: claim.receivedAt, ...consent });
      }
      return true;
    },

    async claimKylePhoneText(claim) {
      // One insert into inbound_texts, linked to nothing.
      return claimInTransaction(claim);
    },

    async findTextNumberForTicket(ticketId) {
      return latestTextNumber(ticketId);
    },

    async authorizeClientText({ ticketId, organizationId, kind }) {
      // One transaction under the number's lock, like
      // desk_authorize_client_text: nothing can change between the checks.
      const ticket = tickets.get(ticketId);
      if (!ticket || ticket.organizationId !== organizationId) return { status: "wrong_client" };
      // Internal reads only (no awaits): nothing can interleave.
      const to = latestTextNumber(ticketId);
      if (!to) return { status: "no_number" };
      const phone = contactPhones.find((entry) => entry.phoneE164 === to);
      if (!phone || phone.organizationId !== organizationId) return { status: "not_client_number" };
      if (phone.textingEnabled === false) return { status: "texting_off" };
      if (optedOutNow(to)) return { status: "opted_out" };
      const outboundId = `outbound-${outboundTexts.length + 1}`;
      outboundTexts.push({
        id: outboundId,
        ticketId,
        organizationId,
        to,
        kind,
        providerMessageId: null,
        outcome: "authorized",
      });
      return { status: "authorized", to, outboundId };
    },

    async confirmClientText({ outboundId, organizationId }) {
      // Like desk_confirm_client_text: the same checks, under the number's
      // lock, right before the send; the row becomes the reservation.
      const entry = outboundTexts.find((text) => text.id === outboundId);
      if (!entry || entry.organizationId !== organizationId || entry.outcome !== "authorized") {
        return { status: "wrong_client" };
      }
      const phone = contactPhones.find((candidate) => candidate.phoneE164 === entry.to);
      const status =
        tickets.get(entry.ticketId)?.organizationId !== organizationId
          ? "wrong_client"
          : !phone || phone.organizationId !== organizationId
            ? "not_client_number"
            : phone.textingEnabled === false
              ? "texting_off"
              : optedOutNow(entry.to)
                ? "opted_out"
                : "confirmed";
      entry.outcome = status === "confirmed" ? "sending" : "revoked";
      return status === "confirmed" ? { status, to: entry.to } : { status };
    },

    async recordClientTextResult(outboundId, providerMessageId) {
      const entry = outboundTexts.find((text) => text.id === outboundId);
      if (entry) Object.assign(entry, { providerMessageId, outcome: providerMessageId ? "sent" : "not_sent" });
    },

    async recordTicketReplyText({ outboundId, providerMessageId, ticketId, ticketMessageId, organizationId, body, authorId, fromNumber, at }) {
      // One transaction, like desk_record_ticket_reply_text.
      await store.recordClientTextResult(outboundId, providerMessageId);
      const entry = outboundTexts.find((text) => text.id === outboundId);
      if (!providerMessageId || !entry) return;
      if (conversationMessages.some((message) => message.ticketMessageId === ticketMessageId)) return;
      const saved = insertConversationMessage({
        organizationId,
        direction: "out",
        body,
        fromNumber,
        toNumber: entry.to,
        providerMessageId,
        deliveryStatus: "queued",
        deliveryStatusAt: at,
        ticketId,
        ticketMessageId,
        authorId,
        createdAt: at,
      });
      applyEarlyDelivery(saved);
    },

    async recordTicketReplyEmailFallback({ ticketId, ticketMessageId, organizationId, body, authorId, at }) {
      if (conversationMessages.some((message) => message.ticketMessageId === ticketMessageId)) return;
      insertConversationMessage({
        organizationId,
        direction: "out",
        body,
        deliveryStatus: "email_fallback",
        deliveryStatusAt: at,
        ticketId,
        ticketMessageId,
        authorId,
        createdAt: at,
      });
    },

    async claimTicketFollowUp(ticketId) {
      if (store.failNextFollowUpClaim) {
        store.failNextFollowUpClaim = false;
        throw new Error("connection to the database lost");
      }
      const entry = followUps.get(ticketId);
      if (!entry || entry.done || entry.claimed) return null;
      entry.claimed = true;
      const followUp: TicketFollowUp & { claimed?: boolean; done?: boolean } = {
        ...entry,
        triage: entry.triage ? { ...entry.triage, flags: [...entry.triage.flags] } : null,
      };
      delete followUp.claimed;
      delete followUp.done;
      return followUp;
    },

    async saveTicketFollowUpTriage(ticketId, triage) {
      const entry = followUps.get(ticketId);
      if (entry) entry.triage = { ...triage, flags: [...triage.flags] };
    },

    async startConversationReply({ organizationId, requestId, body, authorId, expectedTo, seen, fromNumber, at }) {
      // One transaction, like desk_start_conversation_reply.
      const claimedId = replyRequests.get(requestId);
      const claimed = conversationMessages.find((entry) => entry.id === claimedId);
      if (claimed) {
        if (claimed.organizationId !== organizationId || claimed.body !== body) return { status: "conflict" as const };
        return {
          status: "duplicate" as const,
          conversationMessageId: claimed.id,
          to: claimed.toNumber,
          providerMessageId: claimed.providerMessageId,
          sendState: sendStateOf(claimed, at),
        };
      }
      const latest = conversationMessages
        .filter((entry) => entry.organizationId === organizationId && entry.direction === "in")
        .at(-1);
      const to = latest?.fromNumber;
      if (latest && to && expectedTo && to !== expectedTo) return { status: "number_changed" as const, to };
      const view = checkSeen(organizationId, seen);
      if (latest && to && view.check !== "current") return { status: "stale_view" as const };
      if (!latest || !to || !numberSavedTo(to, organizationId)) return { status: "no_number" as const };
      if (optedOutNow(to)) return { status: "opted_out" as const, to };
      if (contactPhones.some((entry) => entry.phoneE164 === to && entry.textingEnabled === false)) {
        return { status: "texting_off" as const, to };
      }
      const saved = insertConversationMessage({
        organizationId,
        direction: "out",
        body,
        fromNumber,
        toNumber: to,
        authorId,
        createdAt: at,
      });
      replyRequests.set(requestId, saved.id);
      const answers = pendingNow(organizationId);
      replyAnswers.set(
        saved.id,
        conversationMessages.filter((entry) => answers.includes(entry.id) && view.saw(entry)).map((entry) => entry.id),
      );
      return { status: "claimed" as const, conversationMessageId: saved.id, to };
    },

    async finishConversationReply({ conversationMessageId, outcome, providerMessageId, at }) {
      const index = conversationMessages.findIndex((entry) => entry.id === conversationMessageId);
      if (index < 0) return;
      const reply = conversationMessages[index];
      reservations.delete(reply.id);
      if (outcome === "not_sent") {
        if (reply.providerMessageId || finishedClaims.has(reply.id)) return;
        conversationMessages.splice(index, 1);
        for (const [requestId, id] of replyRequests) if (id === reply.id) replyRequests.delete(requestId);
        return;
      }
      finishedClaims.add(reply.id);
      if (providerMessageId) {
        Object.assign(reply, { providerMessageId, deliveryStatus: reply.deliveryStatus ?? "queued", deliveryStatusAt: reply.deliveryStatusAt ?? at });
        applyEarlyDelivery(reply);
      }
      // A Ticket reply's Try again answers nothing in the Inbox.
      if (reply.ticketId) return;
      // Only texts pending when the reply was claimed: one assigned meanwhile wasn't in view.
      const answers = new Set(replyAnswers.get(reply.id) ?? []);
      for (const entry of conversationMessages) {
        if (answers.has(entry.id) && entry.pendingState === "pending") entry.pendingState = "answered";
      }
    },

    async startTextRetry({ organizationId, conversationMessageId, authorId, fromNumber, at }) {
      // One transaction under the intake lock and the row's lock, like
      // desk_start_text_retry (no awaits: nothing interleaves).
      const failed = conversationMessages.find(
        (entry) =>
          entry.id === conversationMessageId && entry.organizationId === organizationId && entry.direction === "out",
      );
      if (!failed) return { status: "not_found" as const };
      // The first retry comes back even if a late callback since said the original arrived.
      const earlier = conversationMessages.find((entry) => entry.retryOfId === failed.id);
      if (earlier) {
        return { status: "duplicate" as const, conversationMessageId: earlier.id, sendState: sendStateOf(earlier, at) };
      }
      if (failed.deliveryStatus !== "failed" && failed.deliveryStatus !== "undelivered") {
        return { status: "not_failed" as const };
      }
      const to = failed.toNumber;
      if (!to || !numberSavedTo(to, organizationId)) return { status: "no_number" as const };
      if (optedOutNow(to)) return { status: "opted_out" as const, to };
      if (contactPhones.some((entry) => entry.phoneE164 === to && entry.textingEnabled === false)) {
        return { status: "texting_off" as const, to };
      }
      const saved = insertConversationMessage({
        organizationId,
        direction: "out",
        body: failed.body,
        fromNumber,
        toNumber: to,
        ticketId: failed.ticketId,
        authorId,
        retryOfId: failed.id,
        createdAt: at,
      });
      // A quick reply's retry answers what the original answered.
      if (!failed.ticketId) replyAnswers.set(saved.id, [...(replyAnswers.get(failed.id) ?? [])]);
      return { status: "claimed" as const, conversationMessageId: saved.id, to, body: failed.body };
    },

    async confirmConversationText({ conversationMessageId, organizationId }) {
      // Like desk_confirm_conversation_text: under the number's lock, right
      // before the send; the claim becomes the reservation.
      await store.beforeConversationTextCheck?.();
      if (store.failOptOutLookup) throw new Error("connection to the database lost");
      const claim = conversationMessages.find(
        (entry) =>
          entry.id === conversationMessageId &&
          entry.organizationId === organizationId &&
          entry.direction === "out" &&
          !entry.providerMessageId &&
          !finishedClaims.has(entry.id),
      );
      if (!claim?.toNumber) return { status: "not_found" as const };
      if (claim.retryOfId) {
        // Under the original's row lock: a late callback may have said it arrived.
        const original = conversationMessages.find((entry) => entry.id === claim.retryOfId);
        if (original?.deliveryStatus !== "failed" && original?.deliveryStatus !== "undelivered") {
          conversationMessages.splice(conversationMessages.indexOf(claim), 1);
          replyAnswers.delete(claim.id);
          return { status: "not_retryable" as const };
        }
      }
      const to = claim.toNumber;
      if (!numberSavedTo(to, organizationId)) return { status: "no_number" as const };
      if (contactPhones.some((entry) => entry.phoneE164 === to && entry.textingEnabled === false)) {
        return { status: "texting_off" as const };
      }
      if (optedOutNow(to)) return { status: "opted_out" as const };
      reservations.set(claim.id, to);
      return { status: "confirmed" as const, to };
    },

    textReservedFor(phoneE164) {
      return [...reservations.values()].includes(phoneE164);
    },

    async applyTextDeliveryStatus({ providerMessageId, status, errorCode, at }) {
      // One row-locked update, like desk_record_text_delivery.
      const row = conversationMessages.find(
        (entry) => entry.direction === "out" && entry.providerMessageId === providerMessageId,
      );
      if (!row) {
        // Twilio posted before the desk saved the SID: kept, forward only.
        const early = earlyDeliveries.get(providerMessageId);
        if (!early || textDeliveryAdvances(early.status, status)) {
          earlyDeliveries.set(providerMessageId, { status, errorCode, at, stagedAt: early?.stagedAt ?? at });
        }
        return "staged" as const;
      }
      const current = row.deliveryStatus === "email_fallback" ? null : row.deliveryStatus;
      if (!textDeliveryAdvances(current, status)) return "stale" as const;
      Object.assign(row, { deliveryStatus: status, deliveryStatusAt: at, deliveryErrorCode: errorCode });
      return "applied" as const;
    },

    async deleteStagedTextDeliveriesBefore(cutoff) {
      let removed = 0;
      for (const [sid, early] of earlyDeliveries) {
        if (Date.parse(early.stagedAt) < Date.parse(cutoff)) {
          earlyDeliveries.delete(sid);
          removed += 1;
        }
      }
      return removed;
    },

    async archivePendingGroup({ organizationId, pendingGroupId, seen }) {
      const group = conversationMessages.filter(
        (entry) => entry.organizationId === organizationId && entry.pendingGroupId === pendingGroupId,
      );
      if (group.length === 0) return "not_found" as const;
      const view = checkSeen(organizationId, seen);
      if (view.check === "invalid") return "stale_view" as const;
      const pending = group.filter((entry) => entry.pendingState === "pending" && view.saw(entry));
      if (view.check === "changed" && pending.length > 0) return "stale_view" as const;
      for (const entry of pending) entry.pendingState = "archived";
      return pending.length > 0 ? ("archived" as const) : ("already_handled" as const);
    },

    async listPendingGroupTexts({ organizationId, pendingGroupId }) {
      return groupTexts(organizationId, pendingGroupId).map((entry) => ({ ...entry }));
    },

    async convertPendingGroup({ organizationId, pendingGroupId, title, seen, at }) {
      // One transaction under the client's intake lock, like desk_convert_pending_texts.
      const group = groupTexts(organizationId, pendingGroupId);
      if (group.length === 0) return { status: "not_found" as const };
      const texts = group.filter(inNoTicket);
      if (groupIsStale(organizationId, texts, seen)) return { status: "stale_view" as const };
      if (texts.length === 0) return { status: "already_in_ticket" as const, ticketId: latestTicketOf(group) };
      const first = texts[0];
      const ticket = insertTicket({
        organizationId,
        createdBy: null,
        type: "request",
        channel: "text",
        priority: "normal",
        category: null,
        title,
        description: first.body,
        // Opens at the first text's time; last activity is the convert.
        createdAt: first.createdAt < at ? first.createdAt : at,
      }, { lastActivityAt: first.createdAt > at ? first.createdAt : at });
      moveIntoTicket(texts, ticket.id, "converted", first);
      followUps.set(ticket.id, {
        ticketId: ticket.id,
        kind: "convert",
        welcomePhone: null,
        claimed: false,
        done: false,
        triage: null,
      });
      maybeLoseResponse();
      return { status: "converted" as const, ticket: { ...tickets.get(ticket.id)! } };
    },

    async attachPendingGroup({ organizationId, pendingGroupId, ticketId, seen, at }) {
      // One transaction under the client's intake lock, like desk_attach_pending_texts.
      const group = groupTexts(organizationId, pendingGroupId);
      if (group.length === 0) return { status: "not_found" as const };
      const texts = group.filter(inNoTicket);
      if (groupIsStale(organizationId, texts, seen)) return { status: "stale_view" as const };
      if (texts.length === 0) return { status: "already_in_ticket" as const, ticketId: latestTicketOf(group) };
      const ticket = tickets.get(ticketId);
      if (!ticket || ticket.organizationId !== organizationId) return { status: "ticket_not_found" as const };
      moveIntoTicket(texts, ticket.id, "attached", null);
      const reopen = statusAfterReply(ticket.status);
      patchTicket(ticket.id, { lastActivityAt: at, ...(reopen ?? {}) });
      if (reopen && ticket.status === "done") markNotionResetPending(ticket.id);
      maybeLoseResponse();
      return { status: "attached" as const, ticket: { ...ticket }, previousStatus: ticket.status };
    },

    async listUnfinishedTicketFollowUps() {
      return [...followUps.values()].filter((entry) => !entry.done && !entry.claimed).map((entry) => entry.ticketId);
    },

    async markTicketFollowUpDone(ticketId) {
      const entry = followUps.get(ticketId);
      if (entry) entry.done = true;
    },

    expireFollowUpClaims() {
      for (const entry of followUps.values()) entry.claimed = false;
    },

    async isTextOptedOut(phoneE164) {
      if (store.failOptOutLookup) throw new Error("connection to the database lost");
      return optedOutNow(phoneE164);
    },

    async isTextingDisabled(phoneE164) {
      return contactPhones.some(
        (entry) => entry.phoneE164 === phoneE164 && entry.textingEnabled === false,
      );
    },

    async recordTextKeywordConsent(event) {
      smsConsents.push({ ...event });
    },

    seedWebFormConsent(phoneE164, consent = true) {
      webFormConsents.push({ phoneE164, consent });
    },

    // sms_consent_status (20270102194060_sms_consent_status.sql).
    async getSmsConsentStatus(phoneE164) {
      if (store.failConsentLookup) throw new Error("connection to the database lost");
      if (optedOutNow(phoneE164)) return "opted_out";
      return [...smsConsents, ...webFormConsents].some(
        (row) => row.phoneE164 === phoneE164 && row.consent,
      )
        ? "opted_in"
        : "no_consent";
    },

    async claimWelcomeText(phoneE164, at) {
      if (welcomeTexts.has(phoneE164)) return false;
      welcomeTexts.set(phoneE164, at);
      return true;
    },

    async releaseWelcomeText(phoneE164) {
      welcomeTexts.delete(phoneE164);
    },

    async claimInboundEmailAlert(emailId) {
      if (inboundEmailAlerts.has(emailId)) return false;
      inboundEmailAlerts.add(emailId);
      return true;
    },

    async releaseInboundEmailAlert(emailId) {
      inboundEmailAlerts.delete(emailId);
    },

    async recordDelivery({ at, ...input }) {
      // Mirrors desk_record_ticket_delivery.
      if (store.failDeliveryRecord) throw new Error("connection to the database lost");
      if (input.messageId && deliveries.some((row) => row.messageId === input.messageId)) return;
      const row: FakeDelivery = {
        ...input,
        emailedAudiences: [...input.emailedAudiences],
        id: `delivery-${deliveries.length + 1}`,
        attempt: 1,
        createdAt: at,
        updatedAt: at,
      };
      if (row.kind === "done") {
        const earlier = deliveries.filter((entry) => entry.ticketId === row.ticketId && entry.kind === "done");
        if (earlier.some((entry) => Date.parse(entry.doneAt!) === Date.parse(row.doneAt!))) return;
        if (earlier.some((entry) => Date.parse(entry.doneAt!) > Date.parse(row.doneAt!))) {
          if (row.status === "failed") row.status = "cancelled";
        } else {
          for (const entry of earlier) {
            if (entry.status === "failed" && Date.parse(entry.doneAt!) < Date.parse(row.doneAt!)) {
              Object.assign(entry, { status: "cancelled", updatedAt: at });
            }
          }
        }
      }
      deliveries.push(row);
    },

    async claimDelivery(input) {
      // Mirrors desk_claim_ticket_delivery. No awaits: nothing interleaves.
      const row = deliveries.find(
        (entry) =>
          entry.ticketId === input.ticketId &&
          ("messageId" in input
            ? entry.kind === "reply" && entry.messageId === input.messageId
            : entry.kind === "done" && entry.id === input.deliveryId),
      );
      if (!row) return { status: "not_found" };
      if (row.status === "sending" && (row.kind === "done" || Date.parse(input.at) - Date.parse(row.updatedAt) < 600_000)) {
        return { status: "in_flight" };
      }
      let body: string | null = null;
      if ("messageId" in input) {
        if (!["failed", "uncertain", "sending"].includes(row.status)) return { status: "not_retryable" };
        const message = messages.find((entry) => entry.id === row.messageId);
        if (!message || message.visibility !== "public" || message.isSystem) return { status: "not_retryable" };
        body = message.body;
      } else {
        if (row.status !== "failed" || row.attempt >= input.maxAttempts) return { status: "not_retryable" };
        const ticket = tickets.get(row.ticketId);
        if (ticket?.status !== "done" || ticket.doneAt !== row.doneAt) {
          Object.assign(row, { status: "cancelled", updatedAt: input.at });
          return { status: "not_retryable" };
        }
      }
      Object.assign(row, { status: "sending", attempt: row.attempt + 1, updatedAt: input.at });
      return {
        status: "claimed",
        deliveryId: row.id,
        attempt: row.attempt,
        emailedAudiences: [...row.emailedAudiences],
        body,
        doneAt: row.doneAt,
      };
    },

    async finishDelivery({ deliveryId, attempt, at, ...outcome }) {
      if (store.failDeliveryRecord) throw new Error("connection to the database lost");
      const row = deliveries.find((entry) => entry.id === deliveryId);
      if (!row || row.attempt !== attempt || row.status !== "sending") return false;
      Object.assign(row, outcome, { emailedAudiences: [...outcome.emailedAudiences], updatedAt: at });
      return true;
    },

    async listFailedDoneNotices({ createdAfter, updatedBefore, maxAttempts, limit }) {
      return deliveries
        .filter(
          (row) =>
            row.kind === "done" &&
            row.status === "failed" &&
            Date.parse(row.createdAt) >= Date.parse(createdAfter) &&
            Date.parse(row.updatedAt) <= Date.parse(updatedBefore) &&
            row.attempt < maxAttempts,
        )
        .slice(0, limit)
        .map((row) => ({ deliveryId: row.id, ticketId: row.ticketId }));
    },

    async getOrganizationNotionClient(organizationId) {
      return organizations.get(organizationId)?.notionClientPageId ?? null;
    },

    async getTicketNotionTask(ticketId) {
      const task = notionTasks.get(ticketId);
      return task ? { ...task } : null;
    },

    async startNotionTaskCreate(ticketId, at) {
      const claim = notionTaskCreates.get(ticketId);
      if (!claim) {
        notionTaskCreates.set(ticketId, { attemptedAt: at, taskId: null, uncertainAt: null });
        return { status: "started" };
      }
      return {
        status: "attempted",
        attemptedAt: claim.attemptedAt,
        taskId: claim.taskId,
        uncertainNoticed: claim.uncertainAt !== null,
      };
    },

    async releaseNotionTaskCreate(ticketId) {
      if (notionTaskCreates.get(ticketId)?.taskId === null) notionTaskCreates.delete(ticketId);
    },

    async recordNotionTaskCreated(ticketId, taskId) {
      const claim = notionTaskCreates.get(ticketId);
      if (claim) claim.taskId = taskId;
    },

    async markNotionTaskCreateUncertain(ticketId, at) {
      const claim = notionTaskCreates.get(ticketId);
      if (!claim || claim.taskId !== null || claim.uncertainAt !== null) return false;
      claim.uncertainAt = at;
      return true;
    },

    async saveTicketNotionTask({ ticketId, taskId }) {
      // Mirrors the unique Ticket key: a Ticket has at most one task.
      if (notionTasks.has(ticketId)) throw new Error("Ticket already has a Notion task");
      notionTasks.set(ticketId, { ticketId, taskId, status: "To do", resetPending: null, revision: 0 });
    },

    async claimNotionTaskReset(ticketId, resetPending, revision) {
      // Like desk_claim_notion_task_reset: one atomic compare-and-swap,
      // fenced on the task revision read and the Ticket not being Done.
      const task = notionTasks.get(ticketId);
      if (!task || task.revision !== revision) return null;
      if (tickets.get(ticketId)?.status === "done") return null;
      const matches =
        resetPending === null
          ? task.resetPending === null && task.status === "Done"
          : task.resetPending === resetPending;
      if (!matches || claimedResets.has(ticketId)) return null;
      const token = `reset-${(resetSeq += 1)}`;
      writeTask(ticketId, { resetPending: token });
      claimedResets.add(ticketId);
      resetRequestedAgain.delete(ticketId);
      return token;
    },

    async finishNotionTaskReset(ticketId, token) {
      const task = notionTasks.get(ticketId);
      if (!task || task.resetPending !== token) return "stale";
      claimedResets.delete(ticketId);
      if (resetRequestedAgain.delete(ticketId)) {
        writeTask(ticketId, { status: "To do", resetPending: `reset-${(resetSeq += 1)}` });
        return "again";
      }
      writeTask(ticketId, { status: "To do", resetPending: null });
      return "finished";
    },

    async releaseNotionTaskReset(ticketId, token) {
      if (notionTasks.get(ticketId)?.resetPending === token) {
        claimedResets.delete(ticketId);
        resetRequestedAgain.delete(ticketId);
      }
    },

    expireNotionResetClaims() {
      claimedResets.clear();
    },

    async completeTicketFromNotion({ ticketId, expectedRevision, at, note }) {
      // One transaction, like desk_complete_ticket_from_notion.
      const ticket = tickets.get(ticketId);
      if (!ticket || ticket.revision !== expectedRevision || ticket.status === "done") return null;
      // A reopen whose Notion reset is still pending: the task's Done is old.
      if (notionTasks.get(ticketId)?.resetPending) return null;
      patchTicket(ticketId, { status: "done", doneAt: at, lastActivityAt: at });
      insertMessage({
        ticketId,
        organizationId: ticket.organizationId,
        authorId: null,
        visibility: "public",
        channel: ticket.channel,
        body: note,
        isSystem: true,
        createdAt: at,
      });
      writeTask(ticketId, { status: "Done" });
      return { previousStatus: ticket.status };
    },

    async listNotionTasksForUnfinishedTickets() {
      return [...notionTasks.values()]
        .filter((task) => tickets.get(task.ticketId)?.status !== "done")
        .map((task) => ({ ...task, ticketRevision: tickets.get(task.ticketId)?.revision ?? "" }));
    },

    async startRelayAlert(alert) {
      const row: RelayAlert = { ...alert, providerMessageId: null };
      const id = `alert-${(alertSeq += 1)}`;
      relayAlerts.push(row);
      alertsById.set(id, row);
      pendingAlerts.add(row);
      return id;
    },

    async finishRelayAlert(alertId, providerMessageId) {
      const row = alertsById.get(alertId);
      if (!row || !pendingAlerts.has(row)) return;
      row.providerMessageId = providerMessageId;
      pendingAlerts.delete(row);
    },

    async discardRelayAlert(alertId) {
      const row = alertsById.get(alertId);
      if (!row || !pendingAlerts.has(row)) return;
      pendingAlerts.delete(row);
      alertsById.delete(alertId);
      relayAlerts.splice(relayAlerts.indexOf(row), 1);
    },

    async recordUnmatchedText(input) {
      // One transaction, like desk_record_unmatched_text.
      const { providerMessageId, fromNumber, receivedAt } = input;
      if (inboundTexts.some((entry) => entry.providerMessageId === providerMessageId)) {
        return { status: "duplicate" };
      }
      // Re-checked under the per-number lock: an assignment may have saved
      // the number since the desk looked it up.
      if (contactPhones.some((entry) => entry.phoneE164 === fromNumber)) {
        return { status: "matched" };
      }
      if (!claimInTransaction({ providerMessageId, fromNumber, receivedAt })) {
        return { status: "duplicate" };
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
      return { status: "recorded", unmatchedText: { ...entry } };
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

    async assignUnmatchedTexts({ unmatchedTextId, organizationId, contactName, at }) {
      // One transaction, like desk_assign_unmatched_texts_to_conversation: all or nothing.
      const clicked = unmatchedTexts.find((entry) => entry.id === unmatchedTextId);
      if (!clicked) return { status: "not_found" };
      if (clicked.outcome !== "pending") {
        return { status: "already_resolved", outcome: clicked.outcome };
      }
      const owner = contactPhones.find((entry) => entry.phoneE164 === clicked.fromNumber);
      if (owner && owner.organizationId !== organizationId) return { status: "number_taken" };
      if (!owner) contactPhones.push({ organizationId, contactName, phoneE164: clicked.fromNumber });

      const held = unmatchedTexts
        .filter((entry) => entry.fromNumber === clicked.fromNumber && entry.outcome === "pending")
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      // Under the client's intake lock: the client's current pending group, or a new one.
      const pendingGroupId =
        conversationMessages.find(
          (entry) => entry.organizationId === organizationId && entry.pendingState === "pending",
        )?.pendingGroupId ?? `pending-group-${(pendingGroupSeq += 1)}`;
      for (const text of held) {
        const saved = insertConversationMessage({
          organizationId,
          direction: "in",
          body: text.body,
          fromNumber: text.fromNumber,
          providerMessageId: text.providerMessageId,
          pendingState: "pending",
          pendingGroupId,
          createdAt: text.receivedAt,
        });
        const inbound = inboundTexts.find((entry) => entry.providerMessageId === text.providerMessageId);
        if (inbound) inbound.conversationMessageId = saved.id;
        Object.assign(text, { outcome: "assigned", organizationId, ticketId: null, resolvedAt: at });
      }
      maybeLoseResponse();
      return { status: "assigned", savedContact: !owner, moved: held.length, pendingGroupId };
    },
  };
  return store;
}

export interface RecordingMailer extends Mailer {
  readonly sent: DeskEmail[];
  /** Make every send fail, as Resend erroring would. */
  failing: boolean;
  /** Audiences whose email Resend refuses (a 429: nothing was sent). */
  refusing: EmailAudience[];
  /** Emails of one kind. */
  sentOf(kind: DeskEmail["kind"]): DeskEmail[];
}

export function createRecordingMailer(): RecordingMailer {
  const sent: DeskEmail[] = [];
  const fake: RecordingMailer = {
    sent,
    failing: false,
    refusing: [],
    async send(email) {
      // Mirrors the Resend adapter: an email with nobody to send to is dropped.
      if (email.to.length === 0) return;
      if (fake.failing) throw new Error("Resend is down");
      if (fake.refusing.includes(email.audience)) throw new SafeOperationError("ticket_email", undefined, 429);
      sent.push(email);
    },
    sentOf(kind) {
      return sent.filter((email) => email.kind === kind);
    },
  };
  return fake;
}

export interface RecordingSmsGateway extends SmsGateway {
  /** Every text Twilio took, with its StatusCallback URL when one was set. */
  readonly sent: OutboundSms[];
  /** Make every send fail, refused by Twilio (a 503: nothing was sent). */
  failing: boolean;
  /**
   * Make every send time out after Twilio took it: the text goes out, but
   * the desk only sees a timeout (its outcome is unknown).
   */
  timingOut: boolean;
  /** Act like the gateway before A2P approval: log, send nothing. */
  disabled: boolean;
  /** Runs at the start of each send, as other requests would while Twilio answers. */
  onSend: ((message: OutboundSms) => Promise<void> | void) | null;
}

/** A provider's answer that proves nothing was done (Twilio or Notion said 503). */
export function providerRefusal(operation: string) {
  return new SafeOperationError(operation, undefined, 503);
}

/** What a fetch aborted by `AbortSignal.timeout` throws: no status, outcome unknown. */
export function providerTimeout() {
  const error = new Error("The operation was aborted due to timeout");
  error.name = "TimeoutError";
  return error;
}

export function createRecordingSmsGateway(): RecordingSmsGateway {
  const sent: OutboundSms[] = [];
  const fake: RecordingSmsGateway = {
    sent,
    failing: false,
    timingOut: false,
    disabled: false,
    onSend: null,
    async send(message) {
      await fake.onSend?.(message);
      if (fake.failing) throw providerRefusal("twilio send");
      if (fake.disabled) return { providerMessageId: null };
      sent.push(
        message.statusCallbackUrl
          ? { to: message.to, body: message.body, statusCallbackUrl: message.statusCallbackUrl }
          : { to: message.to, body: message.body },
      );
      if (fake.timingOut) throw providerTimeout();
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
  /** Make every call fail, refused by Notion (a 503: nothing was done). */
  failing: boolean;
  /**
   * Make every create and status change time out: a create is made in
   * Notion anyway, and a status change lands only when
   * `deliverLateUpdates` runs (a PATCH that arrives after the desk gave up).
   */
  timingOut: boolean;
  /** Apply the status changes that timed out. */
  deliverLateUpdates(): void;
  /** Kyle changes a task's Status in Notion. */
  setStatusInNotion(taskId: string, status: string): void;
  /** The task for a Ticket, if one exists. */
  taskFor(ticketId: string): (FakeNotionTask & { taskId: string }) | null;
}

export function createFakeNotionTasks(): FakeNotionTasks {
  const tasks: FakeNotionTasks["tasks"] = new Map();
  let taskSeq = 0;
  const lateUpdates: Array<[string, NotionTaskStatus]> = [];
  const fake: FakeNotionTasks = {
    tasks,
    failing: false,
    timingOut: false,
    deliverLateUpdates() {
      for (const [taskId, status] of lateUpdates.splice(0)) {
        const task = tasks.get(taskId);
        if (task) tasks.set(taskId, { ...task, status });
      }
    },
    async createTask({ ticket, triageSummary, clientPageId }) {
      if (fake.failing) throw providerRefusal("notion create");
      taskSeq += 1;
      const taskId = `notion-task-${taskSeq}`;
      tasks.set(taskId, {
        ticketId: ticket.id,
        title: ticket.title,
        status: "To do",
        clientPageId,
        triageSummary,
      });
      if (fake.timingOut) throw providerTimeout();
      return { taskId };
    },
    async setTaskStatus(taskId, status: NotionTaskStatus) {
      if (fake.failing) throw providerRefusal("notion update");
      if (fake.timingOut) {
        lateUpdates.push([taskId, status]);
        throw providerTimeout();
      }
      const task = tasks.get(taskId);
      if (task) tasks.set(taskId, { ...task, status });
    },
    async getTaskStatus(taskId) {
      if (fake.failing) throw providerRefusal("notion read");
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
/** The site's URL in tests: alert links start with it. */
export const testSiteUrl = "https://kygrsolutions.test";
/** Kyle's personal phone in tests: Relay alerts go here; his texts get one auto-answer. */
export const testKylePhone = "+14785550199";
/** The Business number in tests: Kyle's texts go out from it. */
export const testBusinessNumber = "+14787775799";

/** A desk wired to fresh fakes, plus the fakes for seeding and assertions. */
/** A Portal Ticket the test expects to be created; throws otherwise. */
export function created<T extends { status: string }>(result: T): Extract<T, { status: "created" }> {
  if (result.status !== "created") throw new Error(`expected a created Ticket, got ${result.status}`);
  return result as Extract<T, { status: "created" }>;
}

export function createTestDesk(config: Partial<DeskConfig> = {}) {
  const ports = {
    store: createInMemoryTicketStore(),
    mailer: createRecordingMailer(),
    sms: createRecordingSmsGateway(),
    notion: createFakeNotionTasks(),
    triage: createFakeTriage(),
    clock: fixedClock(),
    config: {
      adminEmails: [testAdminEmail],
      kylePersonalPhone: testKylePhone,
      siteUrl: testSiteUrl,
      businessNumber: testBusinessNumber,
      ...config,
    },
  };
  const desk = createTicketDesk(ports);
  // An Inbox action that names no `seen` acts from an up-to-date page.
  // Pass `seen` (null included) to test what the desk does with it.
  function upToDate<T extends { organizationId: string; seen?: SeenTexts | null }>(input: T): T {
    if ("seen" in input) return input;
    const inbound = ports.store.conversationFor(input.organizationId).filter((entry) => entry.direction === "in");
    const newest = inbound.at(-1);
    return { ...input, seen: newest ? { throughId: newest.id, textCount: inbound.length } : null };
  }
  return {
    ...ports,
    desk: {
      ...desk,
      replyInConversation: (input) => desk.replyInConversation(upToDate(input)),
      dismissPendingTexts: (input) => desk.dismissPendingTexts(upToDate(input)),
      convertPendingTexts: (input) => desk.convertPendingTexts(upToDate(input)),
      attachPendingTexts: (input) => desk.attachPendingTexts(upToDate(input)),
    } satisfies typeof desk,
  };
}
