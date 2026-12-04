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
  DeskConfig,
  DeskEmail,
  DeskMessage,
  DeskTicket,
  HeldAnswer,
  HeldConversation,
  HeldAnswerAuthorization,
  HeldText,
  OutboundClientTextOutcome,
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
import { formatRelayAlert, statusAfterReply, textJoinsTicket, textTicketTitle } from "@/lib/ticketDesk/rules";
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

export interface InMemoryTicketStore extends TicketStore {
  readonly organizations: Map<string, FakeOrganization>;
  readonly contactPhones: FakeContactPhone[];
  /** The Relay alert log: every alert texted to Kyle's phone. */
  readonly relayAlerts: RelayAlert[];
  /** The Relay reply log: every text from Kyle's phone and what became of it. */
  readonly relayReplies: Array<RelayReplyClaim & Partial<RelayReplyOutcome>>;
  /** Kyle's admin profile, the author of his Relay replies; null to remove it. */
  adminAuthor: { id: string; email: string } | null;
  /**
   * Claimed inbound texts, with the Ticket and client message each was
   * linked to, and whether it opened that Ticket (never split).
   */
  readonly inboundTexts: Array<
    InboundTextClaim & {
      ticketId: string | null;
      messageId: string | null;
      opensTicket: boolean;
    }
  >;
  /** Held conversations (admin-only), oldest first. */
  readonly heldConversations: HeldConversation[];
  /** Held texts (admin-only), oldest first. */
  readonly heldTexts: HeldText[];
  /** A held conversation's texts, oldest first. */
  heldTextsFor(heldConversationId: string): HeldText[];
  /** The admin who settled a held conversation (null for SMS or unsettled). */
  heldSettledBy(heldConversationId: string): string | null;
  /**
   * Make the next text intake (opening a Ticket, a keyword, an Unmatched
   * text, or a Relay reply's log row) fail after its claim is written, as
   * an interrupted transaction would: the whole write rolls back and the
   * call throws.
   */
  interruptNextIntake: boolean;
  /**
   * Make the next `#new` split or Unmatched assignment commit and then
   * throw, as when the database committed but its response was lost.
   */
  loseNextCommitResponse: boolean;
  /**
   * Every text the desk authorized to a client (`outbound_client_texts`):
   * about a Ticket, or Kyle's answer to a held conversation (keyed by his
   * Relay reply's MessageSid).
   */
  readonly outboundTexts: Array<{
    id: string;
    ticketId: string | null;
    heldConversationId: string | null;
    relayProviderMessageId: string | null;
    organizationId: string;
    to: string;
    kind: "reply" | "done" | "answer";
    providerMessageId: string | null;
    outcome: OutboundClientTextOutcome;
    authorizedAt: string;
    /** When the re-check confirmed it (the store clock's time). */
    sendingAt: string | null;
    /** For an answer: the newest held text when it was authorized. */
    latestHeldTextId: string | null;
    /** For an answer: Kyle's whole Relay reply and the answer in it (the backstop's). */
    replyText?: string | null;
    answerBody?: string | null;
  }>;
  /** Kyle's SMS answers to held conversations (admin-only), oldest first. */
  readonly heldAnswers: HeldAnswer[];
  /** A held conversation's answers, oldest first. */
  heldAnswersFor(heldConversationId: string): HeldAnswer[];
  /** Each new Ticket's follow-up (`ticket_follow_ups`), by Ticket ID. */
  readonly followUps: Map<string, TicketFollowUp & { claimed: boolean; done: boolean }>;
  /** Let every live follow-up claim's lease run out (a crashed request). */
  expireFollowUpClaims(): void;
  /** Seed a keyword row in `sms_consents`, as an earlier STOP or START would. */
  recordTextKeywordConsent(event: TextKeywordConsent): Promise<void>;
  /** Keyword rows in the consent and opt-out record (`sms_consents`), oldest first. */
  readonly smsConsents: TextKeywordConsent[];
  /** Contact numbers that got their Client setup welcome text, with when. */
  readonly welcomeTexts: Map<string, string>;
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
   * Seed a Text Ticket opened from a client's text, as Kyle's approval of a
   * held text leaves it: the Ticket (Channel text, no author) and the
   * text's inbound link as its opener, so replies text that number.
   */
  seedTextTicket(seed: {
    organizationId: string;
    fromNumber: string;
    body: string;
    /** When the text arrived; defaults to the test clock's default now. */
    at?: string;
    providerMessageId?: string;
  }): DeskTicket;
  /**
   * Seed a Relay alert Twilio accepted, as if it was texted to Kyle's phone
   * (by default about a Ticket, at the test clock's default now).
   */
  seedRelayAlert(alert: Partial<Omit<RelayAlert, "pending">> & { body: string }): RelayAlert;
  messagesFor(ticketId: string): DeskMessage[];
}

/** A follow-up send's attempt and delivery flags (`*_attempted_at`, `*_delivered_at`). */
const followUpSendKeys = {
  reply: ["replyAttempted", "replyDelivered"],
  kyle_alert: ["kyleAlertAttempted", "kyleAlerted"],
} as const;

/** `clock` stands in for the database's now() (when a send is confirmed). */
export function createInMemoryTicketStore(clock: Clock = fixedClock()): InMemoryTicketStore {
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
  const notionTaskCreates: InMemoryTicketStore["notionTaskCreates"] = new Map();
  // Relay alerts by ID, and the ones still pending (sent or being sent, outcome unrecorded).
  const alertsById = new Map<string, RelayAlert>();
  const pendingAlerts = new Set<RelayAlert>();
  let alertSeq = 0;
  const unmatchedTexts: UnmatchedText[] = [];
  const heldConversations: HeldConversation[] = [];
  const heldTexts: HeldText[] = [];
  const heldAnswers: HeldAnswer[] = [];
  // Stands in for held_conversations_number_seq: only the store assigns it.
  let heldNumberSeq = 0;
  let heldTextSeq = 0;
  let heldAnswerSeq = 0;
  // Each held text's inbound claim (held_texts.inbound_text_id), by MessageSid.
  const heldInboundIds = new Map<string, string>();
  // Who settled each held conversation (null for SMS).
  const heldSettledBy = new Map<string, string | null>();
  function heldTextsOf(heldConversationId: string): HeldText[] {
    return heldTexts
      .filter((entry) => entry.heldConversationId === heldConversationId)
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
      .map((entry) => ({ ...entry }));
  }
  const outboundTexts: InMemoryTicketStore["outboundTexts"] = [];
  const followUps: InMemoryTicketStore["followUps"] = new Map();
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

  /** The client's most recently active Ticket. */
  function latestTicketOf(organizationId: string): DeskTicket | undefined {
    return [...tickets.values()]
      .filter((ticket) => ticket.organizationId === organizationId)
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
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
  /** The newest held text by insertion order (held_texts.seq), never by received_at. */
  function latestHeldTextOf(heldConversationId: string): HeldText | null {
    return heldTexts.filter((text) => text.heldConversationId === heldConversationId).at(-1) ?? null;
  }

  /** desk_authorize_held_answer's checks: why this answer can't be sent now, or null. */
  function heldAnswerRefusal(
    heldConversationId: string,
    organizationId: string,
  ): HeldAnswerAuthorization | null {
    const conversation = heldConversations.find((entry) => entry.id === heldConversationId);
    if (!conversation || conversation.organizationId !== organizationId) return { status: "wrong_client" };
    if (conversation.state !== "held" && conversation.state !== "answered") return { status: "settled" };
    const latest = latestHeldTextOf(heldConversationId);
    if (!latest) return { status: "no_number" };
    const phone = contactPhones.find((entry) => entry.phoneE164 === latest.fromNumber);
    if (!phone || phone.organizationId !== organizationId) return { status: "not_client_number" };
    if (phone.textingEnabled === false) return { status: "texting_off" };
    if (optedOutNow(latest.fromNumber)) return { status: "opted_out" };
    return null;
  }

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

  /** A split or assignment committed: the caller loses the response. */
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

  /**
   * Log a Relay reply inside a fake transaction: false when its provider
   * message ID is already logged; with `interruptNextIntake`, nothing is
   * written and the call throws. Returns the new log row.
   */
  function claimRelayInTransaction(
    claim: RelayReplyClaim,
    outcome: Partial<RelayReplyOutcome>,
  ): InMemoryTicketStore["relayReplies"][number] | null {
    // Only the answer's own write may log a reply that has an answer send,
    // except where a settled one (revoked, not sent) says the reply goes.
    if (
      outcome.outcome === "answered"
        ? replyLogged(claim.providerMessageId)
        : replyClaimed(claim.providerMessageId) && !settledAnswerAllows(claim.providerMessageId, outcome)
    ) {
      return null;
    }
    if (store.interruptNextIntake) {
      store.interruptNextIntake = false;
      throw new Error("Relay reply interrupted");
    }
    const row = { ...claim, ...outcome };
    relayReplies.push(row);
    return row;
  }

  function replyLogged(providerMessageId: string): boolean {
    return relayReplies.some((entry) => entry.providerMessageId === providerMessageId);
  }

  /**
   * Like the database's per-MessageSid fence: the reply is logged, or it
   * has an answer send (whatever its outcome), so no other path may write it.
   */
  function replyClaimed(providerMessageId: string): boolean {
    return replyLogged(providerMessageId) || answerSendOf(providerMessageId) !== undefined;
  }

  function answerSendOf(providerMessageId: string) {
    return outboundTexts.find(
      (text) => text.kind === "answer" && text.relayProviderMessageId === providerMessageId,
    );
  }

  /**
   * An unlogged reply whose answer send was settled without reaching the
   * client (`revoked`, `not_sent`) may still be logged where its state says,
   * like desk_post_relay_reply and desk_record_relay_reply: posted on the
   * Ticket its own conversation was approved into, or rejected about its
   * own conversation. Nowhere else.
   */
  function settledAnswerAllows(providerMessageId: string, outcome: Partial<RelayReplyOutcome>): boolean {
    if (replyLogged(providerMessageId)) return false;
    const send = answerSendOf(providerMessageId);
    if (!send || (send.outcome !== "revoked" && send.outcome !== "not_sent")) return false;
    const conversation = heldConversations.find((held) => held.id === send.heldConversationId);
    if (outcome.outcome === "relayed") {
      return conversation?.state === "approved" && !!outcome.ticketId && conversation.ticketId === outcome.ticketId;
    }
    if (outcome.outcome === "rejected") return outcome.heldConversationId === send.heldConversationId;
    return false;
  }

  function staleHeldAnswer(text: InMemoryTicketStore["outboundTexts"][number], before: string): boolean {
    // Every outcome: an answer whose reply was never logged is settled.
    return (
      text.kind === "answer" &&
      (text.sendingAt ?? text.authorizedAt) < before &&
      !replyLogged(text.relayProviderMessageId ?? "")
    );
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
    outboundTexts,
    followUps,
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
    notionTaskCreates,
    unmatchedTexts,
    heldConversations,
    heldTexts,
    heldAnswers,

    heldAnswersFor(heldConversationId) {
      return heldAnswers
        .filter((entry) => entry.heldConversationId === heldConversationId)
        .map((entry) => ({ ...entry }));
    },

    heldTextsFor(heldConversationId) {
      return heldTextsOf(heldConversationId);
    },

    heldSettledBy(heldConversationId) {
      return heldSettledBy.get(heldConversationId) ?? null;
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

    seedTextTicket({ organizationId, fromNumber, body, at = "2026-12-02T15:00:00.000Z", providerMessageId }) {
      const ticket = insertTicket({
        organizationId,
        createdBy: null,
        type: "request",
        channel: "text",
        priority: "normal",
        category: null,
        title: textTicketTitle(body),
        description: body,
        createdAt: at,
      });
      inboundTexts.push({
        providerMessageId: providerMessageId ?? `SMseed-${ticket.id}`,
        fromNumber,
        receivedAt: at,
        ticketId: ticket.id,
        messageId: null,
        opensTicket: true,
      });
      return ticket;
    },

    seedRelayAlert(alert) {
      alertSeq += 1;
      const row: RelayAlert = {
        ticketId: null,
        messageId: null,
        sentAt: "2026-12-02T15:00:00.000Z",
        providerMessageId: `SMalert-seed-${alertSeq}`,
        ...alert,
      };
      relayAlerts.push(row);
      alertsById.set(`alert-${alertSeq}`, row);
      return { ...row };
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

    async findLatestTicket(organizationId) {
      const latest = latestTicketOf(organizationId);
      return latest ? { ...latest } : null;
    },

    async holdClientText({ claim, organizationId, body, joinSince }) {
      // One transaction, like desk_hold_client_text: all or nothing.
      if (inboundTexts.some((entry) => entry.providerMessageId === claim.providerMessageId)) {
        return { status: "duplicate" as const };
      }
      if (!numberSavedTo(claim.fromNumber, organizationId)) return { status: "rerouted" as const };
      // The decision, re-made under the client's intake lock: an active
      // Ticket first, then a waiting held conversation, then a new one.
      const latest = latestTicketOf(organizationId);
      if (latest && latest.lastActivityAt >= joinSince) return { status: "join" as const, ticket: { ...latest } };
      if (!claimInTransaction(claim)) return { status: "duplicate" as const };
      let conversation = heldConversations.find(
        (entry) => entry.organizationId === organizationId && entry.state === "held",
      );
      const isNew = !conversation;
      if (!conversation) {
        heldNumberSeq += 1;
        conversation = {
          id: `held-${heldNumberSeq}`,
          number: heldNumberSeq,
          organizationId,
          organizationName: organizationName(organizationId),
          state: "held",
          ticketId: null,
          heldAt: claim.receivedAt,
        };
        heldConversations.push(conversation);
      }
      heldTextSeq += 1;
      const heldText: HeldText = {
        id: `held-text-${heldTextSeq}`,
        heldConversationId: conversation.id,
        fromNumber: claim.fromNumber,
        body,
        receivedAt: claim.receivedAt,
      };
      heldTexts.push(heldText);
      heldInboundIds.set(heldText.id, claim.providerMessageId);
      return {
        status: "held" as const,
        conversation: { ...conversation },
        isNew,
        heldText: { ...heldText },
      };
    },

    async listHeldTexts(heldConversationId) {
      return heldTextsOf(heldConversationId);
    },

    async listHeldTextsForTicket(ticketId) {
      const conversation = heldConversations.find((entry) => entry.ticketId === ticketId);
      return conversation ? heldTextsOf(conversation.id) : [];
    },

    async approveHeldConversation({ heldConversationId, claim, settledBy, titles, reply, at }) {
      // One transaction, like desk_approve_held_conversation: all or nothing.
      const conversation = heldConversations.find((entry) => entry.id === heldConversationId);
      if (!conversation) return { status: "not_found" as const };
      if (claim && replyClaimed(claim.providerMessageId)) return { status: "duplicate" as const };
      if (conversation.state === "answered" || conversation.state === "ignored") {
        return { status: conversation.state };
      }
      if (conversation.state === "approved") {
        const ticket = tickets.get(conversation.ticketId ?? "");
        if (!ticket) return { status: "not_found" as const };
        if (claim) {
          claimRelayInTransaction(claim, {
            outcome: "approved",
            reason: null,
            ticketId: ticket.id,
            messageId: null,
            heldConversationId,
          });
        }
        return { status: "already_approved" as const, ticket: { ...ticket } };
      }
      // The claim first: an interrupted call writes nothing.
      const row = claim
        ? claimRelayInTransaction(claim, { outcome: "approved", reason: null, heldConversationId })
        : null;
      const texts = heldTextsOf(heldConversationId);
      const [first, ...rest] = texts;
      const ticket = insertTicket({
        organizationId: conversation.organizationId,
        createdBy: null,
        type: "request",
        channel: "text",
        priority: "normal",
        category: null,
        title: titles[first.id] || "Text message",
        description: first.body,
        createdAt: at,
      });
      const link = (held: HeldText, messageId: string | null) => {
        const inbound = inboundTexts.find((entry) => heldInboundIds.get(held.id) === entry.providerMessageId);
        if (inbound) Object.assign(inbound, { ticketId: ticket.id, messageId, opensTicket: messageId === null });
      };
      link(first, null);
      for (const held of rest) {
        const message = insertMessage({
          ticketId: ticket.id,
          organizationId: conversation.organizationId,
          authorId: null,
          visibility: "public",
          channel: "text",
          body: held.body,
          isSystem: false,
          createdAt: held.receivedAt,
        });
        link(held, message.id);
      }
      const replyMessage = reply
        ? insertMessage({
            ticketId: ticket.id,
            organizationId: conversation.organizationId,
            authorId: reply.authorId,
            visibility: "public",
            channel: "text",
            body: reply.body,
            isSystem: false,
            createdAt: at,
          })
        : null;
      Object.assign(conversation, { state: "approved", ticketId: ticket.id });
      heldSettledBy.set(conversation.id, settledBy);
      if (row) Object.assign(row, { ticketId: ticket.id, messageId: replyMessage?.id ?? null });
      followUps.set(ticket.id, {
        ticketId: ticket.id,
        kind: "approval",
        splitFromTicketId: null,
        replyMessageId: replyMessage?.id ?? null,
        welcomePhone: null,
        claimed: false,
        replyAttempted: false,
        replyDelivered: false,
        kyleAlertAttempted: false,
        // An admin approval owes Kyle no numbered alert.
        kyleAlerted: claim === null,
        done: false,
        triage: null,
      });
      maybeLoseResponse();
      return {
        status: "approved" as const,
        ticket: { ...tickets.get(ticket.id)! },
        replyMessageId: replyMessage?.id ?? null,
      };
    },

    async recordTextKeyword({ claim, consent }) {
      // One transaction, like desk_record_text_keyword.
      if (!claimInTransaction(claim)) return false;
      if (consent) {
        smsConsents.push({ phoneE164: claim.fromNumber, occurredAt: claim.receivedAt, ...consent });
      }
      return true;
    },

    async appendClientText({ claim, organizationId, ticketId, body }) {
      // One transaction, like desk_append_client_text: all or nothing.
      if (inboundTexts.some((entry) => entry.providerMessageId === claim.providerMessageId)) {
        return { status: "duplicate" as const };
      }
      const ticket = tickets.get(ticketId);
      if (!ticket) throw new Error(`No ticket ${ticketId}`);
      // The number must still be saved to the Ticket's client (it may have
      // been removed or moved since the desk's lookup).
      if (ticket.organizationId !== organizationId || !numberSavedTo(claim.fromNumber, organizationId)) {
        return { status: "rerouted" as const };
      }
      const message = insertMessage({
        ticketId,
        organizationId: ticket.organizationId,
        authorId: null,
        visibility: "public",
        channel: "text",
        body,
        isSystem: false,
        createdAt: claim.receivedAt,
      });
      inboundTexts.push({ ...claim, ticketId, messageId: message.id, opensTicket: false });
      const reopens = ticket.status === "waiting_on_client" || ticket.status === "done";
      patchTicket(ticketId, {
        lastActivityAt: claim.receivedAt,
        ...(reopens ? { status: "open" as const, doneAt: null } : {}),
      });
      if (ticket.status === "done") markNotionResetPending(ticketId);
      return { status: "appended" as const, messageId: message.id, previousStatus: ticket.status };
    },

    async findTextNumberForTicket(ticketId) {
      return latestTextNumber(ticketId);
    },

    async authorizeClientText({ ticketId, organizationId, kind, at }) {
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
        heldConversationId: null,
        relayProviderMessageId: null,
        organizationId,
        to,
        kind,
        providerMessageId: null,
        outcome: "authorized",
        authorizedAt: at,
        sendingAt: null,
        latestHeldTextId: null,
      });
      return { status: "authorized", to, outboundId };
    },

    async confirmClientText({ outboundId, organizationId }) {
      // Like desk_confirm_client_text: the same checks, under the number's
      // lock, right before the send; the row becomes the reservation.
      const entry = outboundTexts.find((text) => text.id === outboundId);
      if (!entry || entry.organizationId !== organizationId) return { status: "wrong_client" };
      if (entry.outcome !== "authorized") return { status: "already_started" };
      const phone = contactPhones.find((candidate) => candidate.phoneE164 === entry.to);
      const conversation = heldConversations.find((held) => held.id === entry.heldConversationId);
      const subjectOrganization = entry.ticketId
        ? tickets.get(entry.ticketId)?.organizationId
        : conversation?.organizationId;
      const status =
        subjectOrganization !== organizationId
          ? "wrong_client"
          : entry.kind === "answer" && conversation?.state !== "held" && conversation?.state !== "answered"
            ? "revoked"
          : !phone || phone.organizationId !== organizationId
            ? "not_client_number"
            : phone.textingEnabled === false
              ? "texting_off"
              : optedOutNow(entry.to)
                ? "opted_out"
                : "confirmed";
      entry.outcome = status === "confirmed" ? "sending" : "revoked";
      entry.sendingAt = status === "confirmed" ? clock.now().toISOString() : null;
      return status === "confirmed" ? { status, to: entry.to } : { status };
    },

    async recordClientTextResult(outboundId, providerMessageId) {
      const entry = outboundTexts.find((text) => text.id === outboundId);
      if (entry) Object.assign(entry, { providerMessageId, outcome: providerMessageId ? "sent" : "not_sent" });
    },

    async authorizeHeldAnswer({ heldConversationId, organizationId, providerMessageId, replyText, body, at }) {
      // One transaction under the reply's and the number's locks, like
      // desk_authorize_held_answer.
      if (replyLogged(providerMessageId)) return { status: "duplicate" };
      const earlier = outboundTexts.find((text) => text.relayProviderMessageId === providerMessageId);
      if (earlier) {
        // This reply's send is about one conversation only.
        if (earlier.heldConversationId !== heldConversationId) {
          return earlier.heldConversationId
            ? { status: "other_conversation", heldConversationId: earlier.heldConversationId }
            : { status: "wrong_client" };
        }
        if (earlier.outcome === "released") {
          // Given back before its re-check: checked again and authorized in
          // place, or revoked when it can't be sent now.
          const refused = heldAnswerRefusal(heldConversationId, organizationId);
          if (refused) {
            earlier.outcome = "revoked";
            return refused;
          }
          Object.assign(earlier, {
            outcome: "authorized",
            authorizedAt: at,
            sendingAt: null,
            to: latestHeldTextOf(heldConversationId)!.fromNumber,
            latestHeldTextId: latestHeldTextOf(heldConversationId)!.id,
            replyText,
            answerBody: body,
          });
          return { status: "authorized", to: earlier.to, outboundId: earlier.id };
        }
        return {
          status: "resumed",
          outboundId: earlier.id,
          outcome: earlier.outcome,
          authorizedAt: earlier.authorizedAt,
          sendingAt: earlier.sendingAt,
        };
      }
      const refused = heldAnswerRefusal(heldConversationId, organizationId);
      if (refused) return refused;
      const latest = latestHeldTextOf(heldConversationId)!;
      const to = latest.fromNumber;
      const outboundId = `outbound-${outboundTexts.length + 1}`;
      outboundTexts.push({
        id: outboundId,
        ticketId: null,
        heldConversationId,
        relayProviderMessageId: providerMessageId,
        organizationId,
        to,
        kind: "answer",
        providerMessageId: null,
        outcome: "authorized",
        authorizedAt: at,
        sendingAt: null,
        latestHeldTextId: latest.id,
        replyText,
        answerBody: body,
      });
      return { status: "authorized", to, outboundId };
    },

    async listStaleHeldAnswers(before) {
      return outboundTexts
        .filter((text) => staleHeldAnswer(text, before))
        .map((text) => text.id);
    },

    async settleStaleHeldAnswer({ outboundId, before, authorId, at }) {
      // One transaction under the reply's lock, like desk_settle_stale_held_answer.
      const entry = outboundTexts.find((text) => text.id === outboundId);
      if (!entry || !staleHeldAnswer(entry, before) || !entry.heldConversationId) return { status: "skipped" };
      const heldConversationId = entry.heldConversationId;
      const claim = {
        providerMessageId: entry.relayProviderMessageId!,
        body: entry.replyText ?? entry.answerBody ?? "",
        receivedAt: entry.authorizedAt,
      };
      if (entry.outcome === "sent") {
        // It went out; only its log row was lost: answered, no notice.
        const state = await store.answerHeldConversation({
          claim,
          heldConversationId,
          body: entry.answerBody ?? "",
          outboundId,
          authorId,
          at,
        });
        return { status: "answered", heldConversationId, state: state! };
      }
      if (entry.outcome !== "sending") {
        // Never sent (authorized, released, revoked, not sent).
        if (entry.outcome === "authorized" || entry.outcome === "released") entry.outcome = "revoked";
        claimRelayInTransaction(claim, {
          outcome: "rejected",
          reason: "held_not_sendable",
          ticketId: null,
          messageId: null,
          heldConversationId,
        });
        const state = heldConversations.find((held) => held.id === heldConversationId)!.state;
        return { status: "not_sent", heldConversationId, state };
      }
      const state = await store.answerHeldConversation({
        claim,
        heldConversationId,
        body: entry.answerBody ?? "",
        outboundId,
        authorId,
        at,
      });
      return { status: "uncertain", heldConversationId, state: state! };
    },

    async releaseHeldAnswer(outboundId) {
      // Marked released, never removed: the reply stays bound to its conversation.
      const entry = outboundTexts.find((text) => text.id === outboundId && text.outcome === "authorized");
      if (entry) entry.outcome = "released";
    },

    async answerHeldConversation({ claim, heldConversationId, body, outboundId, authorId, authorLookupFailed, at }) {
      // One transaction under the client's intake lock, like
      // desk_answer_held_conversation.
      const conversation = heldConversations.find((entry) => entry.id === heldConversationId);
      if (!conversation) throw new Error(`No held conversation ${heldConversationId}`);
      // Approved, with Kyle's profile unread: rolled back, so the retry posts it.
      if (conversation.state === "approved" && !replyLogged(claim.providerMessageId) && authorLookupFailed) {
        throw new Error("admin author unknown");
      }
      const row = claimRelayInTransaction(claim, {
        outcome: "answered",
        reason: null,
        ticketId: null,
        messageId: null,
        heldConversationId,
      });
      if (!row) return null;
      heldAnswerSeq += 1;
      heldAnswers.push({ id: `held-answer-${heldAnswerSeq}`, heldConversationId, body, answeredAt: at });
      // A client text that arrived after the answer was authorized keeps it
      // held: Kyle still decides.
      // Newer by insertion order (held_texts.seq), never by received_at.
      const seenId = outboundTexts.find((text) => text.id === outboundId)?.latestHeldTextId ?? null;
      const seenIndex = heldTexts.findIndex((text) => text.id === seenId);
      const newer =
        seenIndex >= 0 &&
        heldTexts.some((text, index) => index > seenIndex && text.heldConversationId === heldConversationId);
      if (conversation.state === "held" && !newer) conversation.state = "answered";
      // Approved while the answer was in flight: it is on the Ticket too.
      const ticket = conversation.state === "approved" ? tickets.get(conversation.ticketId ?? "") : undefined;
      if (ticket && authorId) {
        const message = insertMessage({
          ticketId: ticket.id,
          organizationId: ticket.organizationId,
          authorId,
          visibility: "public",
          channel: "text",
          body,
          isSystem: false,
          createdAt: at,
        });
        Object.assign(row, { ticketId: ticket.id, messageId: message.id });
        patchTicket(ticket.id, { lastActivityAt: at });
      }
      return conversation.state;
    },

    async findHeldAnswerSend(providerMessageId) {
      const send = outboundTexts.find((text) => text.relayProviderMessageId === providerMessageId);
      return send?.heldConversationId ? { heldConversationId: send.heldConversationId } : null;
    },

    async ignoreHeldConversation({ heldConversationId, claim, settledBy }) {
      // One transaction, like desk_ignore_held_conversation: the MessageSid
      // is checked before anything changes.
      if (claim && replyClaimed(claim.providerMessageId)) return "duplicate";
      const conversation = heldConversations.find((entry) => entry.id === heldConversationId);
      const result = !conversation
        ? "not_found"
        : conversation.state === "approved" || conversation.state === "answered"
          ? conversation.state
          : "ignored";
      if (claim) {
        // With `interruptNextIntake`, this throws before anything changes.
        claimRelayInTransaction(claim, {
          outcome: result === "ignored" ? "ignored" : "rejected",
          reason: result === "ignored" ? null : result === "not_found" ? "unknown_held" : "held_settled",
          ticketId: conversation?.ticketId ?? null,
          messageId: null,
          heldConversationId: conversation ? heldConversationId : null,
        });
      }
      if (conversation?.state === "held") {
        conversation.state = "ignored";
        heldSettledBy.set(conversation.id, settledBy);
      }
      return result;
    },

    async getHeldConversation(id) {
      const conversation = heldConversations.find((entry) => entry.id === id);
      return conversation ? { ...conversation } : null;
    },

    async findHeldConversationByNumber(number) {
      const conversation = heldConversations.find((entry) => entry.number === number);
      return conversation ? { ...conversation } : null;
    },

    async findRelayReply(providerMessageId) {
      const row = relayReplies.find((entry) => entry.providerMessageId === providerMessageId);
      if (!row) return null;
      return { outcome: row.outcome ?? "rejected", ticketId: row.ticketId ?? null };
    },

    async claimTicketFollowUp(ticketId) {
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

    async listUnfinishedTicketFollowUps() {
      return [...followUps.values()].filter((entry) => !entry.done && !entry.claimed).map((entry) => entry.ticketId);
    },

    async startTicketFollowUpSend(ticketId, send) {
      const entry = followUps.get(ticketId);
      if (!entry) return false;
      const [attempted, delivered] = followUpSendKeys[send];
      if (entry[attempted] || entry[delivered]) return false;
      entry[attempted] = true;
      return true;
    },

    async settleTicketFollowUpSend(ticketId, send, outcome) {
      const entry = followUps.get(ticketId);
      const [attempted, delivered] = followUpSendKeys[send];
      if (!entry || entry[delivered]) return;
      if (outcome === "sent") entry[delivered] = true;
      else entry[attempted] = false;
    },

    async markTicketFollowUpDone(ticketId) {
      const entry = followUps.get(ticketId);
      if (entry) entry.done = true;
    },

    async getMessage(messageId) {
      const message = messages.find((entry) => entry.id === messageId);
      return message ? { ...message } : null;
    },

    expireFollowUpClaims() {
      for (const entry of followUps.values()) entry.claimed = false;
    },

    async isTextOptedOut(phoneE164) {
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

    async findLatestRelayAlert({ since, ticketId, heldConversationId }) {
      // Latest sent wins; among equal times, the one recorded last.
      let latest: RelayAlert | null = null;
      for (const alert of relayAlerts) {
        // Only alerts Twilio accepted, or still pending, can be answered.
        if (alert.providerMessageId === null && !pendingAlerts.has(alert)) continue;
        if (alert.sentAt < since) continue;
        if (ticketId !== undefined && alert.ticketId !== ticketId) continue;
        if (heldConversationId !== undefined && alert.heldConversationId !== heldConversationId) continue;
        if (!latest || alert.sentAt >= latest.sentAt) latest = alert;
      }
      if (!latest) return null;
      return pendingAlerts.has(latest) ? { ...latest, pending: true } : { ...latest };
    },

    async hasPendingRelayAlert({ since }) {
      return [...pendingAlerts].some((alert) => alert.sentAt >= since);
    },

    async findTicketByNumber(number) {
      const ticket = [...tickets.values()].find((entry) => entry.number === number);
      return ticket ? { ...ticket } : null;
    },

    async findAdminAuthor() {
      return this.adminAuthor ? { ...this.adminAuthor } : null;
    },

    async findLatestJoinedText(ticketId) {
      // Through the inbound text's direct link to its message.
      let latest: (typeof inboundTexts)[number] | null = null;
      for (const text of inboundTexts) {
        // A Ticket's opener (including a split-off text) is never split.
        if (text.ticketId !== ticketId || !text.messageId || text.opensTicket) continue;
        if (!latest || text.receivedAt >= latest.receivedAt) latest = text;
      }
      const message = latest && messages.find((entry) => entry.id === latest.messageId);
      if (!latest || !message) return null;
      return { messageId: message.id, body: message.body, fromNumber: latest.fromNumber };
    },

    async splitText({ claim, messageId, fromTicketId, title, reply, at }) {
      // One transaction, like desk_split_text: all or nothing.
      const from = tickets.get(fromTicketId);
      const inbound = inboundTexts.find(
        (entry) => entry.messageId === messageId && entry.ticketId === fromTicketId && !entry.opensTicket,
      );
      const message = messages.find((entry) => entry.id === messageId && entry.ticketId === fromTicketId);
      if (!from || !inbound || !message) return null;
      const row = claimRelayInTransaction(claim, { outcome: "split", reason: null });
      if (!row) return null;

      const ticket = insertTicket({
        organizationId: from.organizationId,
        createdBy: null,
        type: "request",
        channel: "text",
        priority: "normal",
        category: null,
        title,
        description: message.body,
        createdAt: at,
      });
      message.ticketId = ticket.id;
      // It now opens the new Ticket, so no later `#new` moves it again.
      Object.assign(inbound, { ticketId: ticket.id, opensTicket: true });
      const note = (ticketId: string, body: string) =>
        insertMessage({
          ticketId,
          organizationId: from.organizationId,
          authorId: null,
          visibility: "internal",
          channel: "text",
          body,
          isSystem: true,
          createdAt: at,
        });
      note(from.id, `Split into #${ticket.number}.`);
      note(ticket.id, `Split from #${from.number}.`);
      const replyMessage = reply
        ? insertMessage({
            ticketId: ticket.id,
            organizationId: from.organizationId,
            authorId: reply.authorId,
            visibility: "public",
            channel: "text",
            body: reply.body,
            isSystem: false,
            createdAt: at,
          })
        : null;
      Object.assign(row, { ticketId: ticket.id, messageId: replyMessage?.id ?? null });
      followUps.set(ticket.id, {
        ticketId: ticket.id,
        kind: "split",
        splitFromTicketId: from.id,
        replyMessageId: replyMessage?.id ?? null,
        welcomePhone: null,
        claimed: false,
        replyAttempted: false,
        replyDelivered: false,
        kyleAlertAttempted: false,
        kyleAlerted: false,
        done: false,
        triage: null,
      });
      maybeLoseResponse();
      return { ticket: { ...tickets.get(ticket.id)! }, replyMessageId: replyMessage?.id ?? null };
    },

    async postRelayReplyMessage({ claim, ticketId, authorId, body, at }) {
      // One transaction, like desk_post_relay_reply.
      const ticket = tickets.get(ticketId);
      if (!ticket) throw new Error(`No ticket ${ticketId}`);
      const row = claimRelayInTransaction(claim, { outcome: "relayed", reason: null, ticketId });
      if (!row) return null;
      const message = insertMessage({
        ticketId,
        organizationId: ticket.organizationId,
        authorId,
        visibility: "public",
        channel: "text",
        body,
        isSystem: false,
        createdAt: at,
      });
      row.messageId = message.id;
      patchTicket(ticketId, { lastActivityAt: at });
      return message.id;
    },

    async recordRelayReply(claim, outcome, settles) {
      // One transaction, like desk_record_relay_reply: a refused answer send
      // is marked not sent first, and rolls back with the log row.
      const send = settles ? outboundTexts.find((text) => text.id === settles.outboundId) : undefined;
      const before = send ? { ...send } : null;
      if (send && send.outcome === "sending" && send.relayProviderMessageId === claim.providerMessageId) {
        Object.assign(send, { outcome: "not_sent", providerMessageId: null });
      }
      try {
        return claimRelayInTransaction(claim, outcome) !== null;
      } catch (error) {
        if (send && before) Object.assign(send, before);
        throw error;
      }
    },

    async ignoreUnmatchedTextByRelay({ claim, unmatchedTextId, at }) {
      // One transaction, like desk_ignore_unmatched_text_by_relay: the
      // MessageSid is checked before anything is dismissed.
      if (replyClaimed(claim.providerMessageId)) return "duplicate";
      const entry = unmatchedTexts.find((text) => text.id === unmatchedTextId);
      const result = !entry ? "not_found" : entry.outcome === "assigned" ? "already_assigned" : "ignored";
      const before = entry ? { ...entry } : null;
      if (entry?.outcome === "pending") {
        Object.assign(entry, { outcome: "ignored", resolvedAt: at });
      }
      try {
        // With `interruptNextIntake`, this fails after the dismissal: the
        // whole transaction rolls back.
        claimRelayInTransaction(claim, {
          outcome: result === "ignored" ? "ignored" : "rejected",
          reason:
            result === "not_found" ? "unmatched_text" : result === "already_assigned" ? "already_assigned" : null,
          ticketId: null,
          messageId: null,
          unmatchedTextId: entry ? unmatchedTextId : null,
        });
      } catch (error) {
        if (entry && before) Object.assign(entry, before);
        throw error;
      }
      return result;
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

    async assignUnmatchedTexts({ unmatchedTextId, organizationId, contactName, titles, at }) {
      // One transaction, like desk_assign_unmatched_texts: all or nothing.
      const clicked = unmatchedTexts.find((entry) => entry.id === unmatchedTextId);
      if (!clicked) return { status: "not_found" };
      if (clicked.outcome !== "pending") {
        return { status: "already_resolved", outcome: clicked.outcome };
      }
      const owner = contactPhones.find((entry) => entry.phoneE164 === clicked.fromNumber);
      if (owner && owner.organizationId !== organizationId) return { status: "number_taken" };

      const pending = unmatchedTexts
        .filter((entry) => entry.fromNumber === clicked.fromNumber && entry.outcome === "pending")
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      const first = pending[0];
      const ticket = insertTicket({
        organizationId,
        createdBy: null,
        type: "request",
        channel: "text",
        priority: "normal",
        category: null,
        title: titles[first.id] || "Text message",
        description: first.body,
        createdAt: at,
      });
      if (!owner) contactPhones.push({ organizationId, contactName, phoneE164: clicked.fromNumber });
      for (const text of pending) {
        const message =
          text === first
            ? null
            : insertMessage({
                ticketId: ticket.id,
                organizationId,
                authorId: null,
                visibility: "public",
                channel: "text",
                body: text.body,
                isSystem: false,
                createdAt: text.receivedAt,
              });
        const inbound = inboundTexts.find((entry) => entry.providerMessageId === text.providerMessageId);
        if (inbound) {
          Object.assign(inbound, { ticketId: ticket.id, messageId: message?.id ?? null, opensTicket: !message });
        }
        Object.assign(text, { outcome: "assigned", organizationId, ticketId: ticket.id, resolvedAt: at });
      }
      followUps.set(ticket.id, {
        ticketId: ticket.id,
        kind: "assignment",
        splitFromTicketId: null,
        replyMessageId: null,
        welcomePhone: owner ? null : clicked.fromNumber,
        claimed: false,
        replyAttempted: false,
        replyDelivered: false,
        kyleAlertAttempted: false,
        kyleAlerted: false,
        done: false,
        triage: null,
      });
      maybeLoseResponse();
      return { status: "assigned", ticket: { ...tickets.get(ticket.id)! }, savedContact: !owner };
    },
  };
  return store;
}

export interface RecordingMailer extends Mailer {
  readonly sent: DeskEmail[];
  /** Make every send fail, as Resend erroring would. */
  failing: boolean;
  /** Emails of one kind. */
  sentOf(kind: DeskEmail["kind"]): DeskEmail[];
}

export function createRecordingMailer(): RecordingMailer {
  const sent: DeskEmail[] = [];
  const fake: RecordingMailer = {
    sent,
    failing: false,
    async send(email) {
      // Mirrors the Resend adapter: an email with nobody to send to is dropped.
      if (email.to.length === 0) return;
      if (fake.failing) throw new Error("Resend is down");
      sent.push(email);
    },
    sentOf(kind) {
      return sent.filter((email) => email.kind === kind);
    },
  };
  return fake;
}

export interface RecordingSmsGateway extends SmsGateway {
  readonly sent: Array<{ to: string; body: string }>;
  /** Make every send fail, refused by Twilio (a 503: nothing was sent). */
  failing: boolean;
  /**
   * Make every send time out after Twilio took it: the text goes out, but
   * the desk only sees a timeout (its outcome is unknown).
   */
  timingOut: boolean;
  /** Act like the gateway before A2P approval: log, send nothing. */
  disabled: boolean;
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
  const sent: Array<{ to: string; body: string }> = [];
  const fake: RecordingSmsGateway = {
    sent,
    failing: false,
    timingOut: false,
    disabled: false,
    async send(message) {
      if (fake.failing) throw providerRefusal("twilio send");
      if (fake.disabled) return { providerMessageId: null };
      sent.push(message);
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
/** Kyle's personal phone in tests: Relay alerts go here, Relay replies come from here. */
export const testKylePhone = "+14785550199";

/** A desk wired to fresh fakes, plus the fakes for seeding and assertions. */
/** A Portal Ticket the test expects to be created; throws otherwise. */
export function created<T extends { status: string }>(result: T): Extract<T, { status: "created" }> {
  if (result.status !== "created") throw new Error(`expected a created Ticket, got ${result.status}`);
  return result as Extract<T, { status: "created" }>;
}

export function createTestDesk(config: Partial<DeskConfig> = {}) {
  const clock = fixedClock();
  const ports = {
    store: createInMemoryTicketStore(clock),
    mailer: createRecordingMailer(),
    sms: createRecordingSmsGateway(),
    notion: createFakeNotionTasks(),
    triage: createFakeTriage(),
    clock,
    config: { adminEmails: [testAdminEmail], kylePersonalPhone: testKylePhone, ...config },
  };
  return { ...ports, desk: createTicketDesk(ports) };
}

/**
 * A saved client's text, for tests that need it on a Text Ticket. A text
 * that joins the client's Ticket active in the last 3 days goes through the
 * desk. One that would open a Ticket is now held for Kyle (ADR-0003), so it
 * is seeded as his approval leaves it: the Text Ticket, opened from this
 * text, and its numbered Relay alert. Returns the Ticket.
 */
export async function textOnTicket(
  world: ReturnType<typeof createTestDesk>,
  input: { organizationId: string; from: string; body: string; providerMessageId: string },
): Promise<DeskTicket> {
  const latest = await world.store.findLatestTicket(input.organizationId);
  if (latest && textJoinsTicket(latest, world.clock.now())) {
    const result = await world.desk.receiveClientText({ ...input, mediaCount: 0 });
    if (result.status !== "joined") throw new Error(`expected the text to join, got ${result.status}`);
    return result.ticket;
  }
  const at = world.clock.now().toISOString();
  const ticket = world.store.seedTextTicket({
    organizationId: input.organizationId,
    fromNumber: input.from,
    body: input.body,
    at,
    providerMessageId: input.providerMessageId,
  });
  world.store.seedRelayAlert({ ticketId: ticket.id, body: formatRelayAlert(ticket, input.body), sentAt: at });
  return ticket;
}
