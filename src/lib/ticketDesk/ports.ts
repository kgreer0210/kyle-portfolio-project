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

/** A STOP-type or START-type keyword texted to the Business number. */
export interface TextKeywordConsent {
  phoneE164: string;
  /** false for STOP-type keywords, true for START-type. */
  consent: boolean;
  /** The keyword as received, upper-cased (e.g. "STOP"). */
  keyword: string;
  /** When the text was received. */
  occurredAt: string;
}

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
  /**
   * Changes whenever the Ticket row does (production: `updated_at`). A
   * change made from an earlier read can require it to be unchanged.
   */
  revision: string;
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
/** A held conversation's state (GLOSSARY.md, "Held text"). */
export type HeldConversationState = "held" | "approved" | "answered" | "ignored";

/**
 * A client's held texts waiting together for Kyle's decision (ADR-0003).
 * Admin-only: never shown to clients.
 */
export interface HeldConversation {
  id: string;
  /** Short number shown as `H7`. Assigned only by the database; never changes. */
  number: number;
  organizationId: string;
  organizationName: string;
  state: HeldConversationState;
  /** The Ticket an approval opened. */
  ticketId: string | null;
  heldAt: string;
}

/** One held text: a client's text to the Business number in a held conversation. */
export interface HeldText {
  id: string;
  heldConversationId: string;
  fromNumber: string;
  /** The text, with the media marker (`textBodyWithMedia`). */
  body: string;
  receivedAt: string;
}

/**
 * Kyle's SMS answer to a held conversation (`held_answers`). Admin-only:
 * the admin shows it with the conversation; no Ticket is made.
 */
export interface HeldAnswer {
  id: string;
  heldConversationId: string;
  body: string;
  answeredAt: string;
}

/** What became of a text the desk authorized to a client (`outbound_client_texts.outcome`). */
export type OutboundClientTextOutcome = "authorized" | "sending" | "revoked" | "sent" | "not_sent" | "released";

/** `TicketStore.authorizeHeldAnswer`'s outcome. */
export type HeldAnswerAuthorization =
  | { status: "authorized"; to: string; outboundId: string }
  /**
   * This same Relay reply (its MessageSid) already has an authorized send:
   * an earlier attempt died before its log row, or is still running (a
   * duplicate delivery). `outcome` says how far it got, so the retry never
   * sends twice; `authorizedAt` and `sendingAt` (when it was confirmed)
   * tell a live attempt from a dead one.
   */
  | {
      status: "resumed";
      outboundId: string;
      outcome: OutboundClientTextOutcome;
      authorizedAt: string;
      sendingAt: string | null;
    }
  /** The conversation is approved or ignored: there's nothing to answer. */
  | { status: "settled" }
  /**
   * This reply's answer send names another conversation (an overlapping
   * delivery routed elsewhere): resume on that one, never this.
   */
  | { status: "other_conversation"; heldConversationId: string }
  /** This reply is already logged (`relay_replies`): nothing to do. */
  | { status: "duplicate" }
  | {
      status: "wrong_client" | "no_number" | "not_client_number" | "texting_off" | "opted_out";
    };

/** `TicketStore.holdClientText`'s outcome. */
export type HoldClientTextResult =
  | {
      status: "held";
      conversation: HeldConversation;
      /** Whether this text started the conversation. */
      isNew: boolean;
      heldText: HeldText;
    }
  | { status: "duplicate" }
  /** The number is no longer saved to that client: nothing written; route again. */
  | { status: "rerouted" }
  /**
   * Re-checked under the client's intake lock, the client now has a Ticket
   * active within the join window (another text joined or opened it since
   * the caller's read): nothing written; join the text to `ticket`.
   */
  | { status: "join"; ticket: DeskTicket };

/** `TicketStore.approveHeldConversation`'s outcome. */
export type ApproveHeldConversationResult =
  | { status: "approved"; ticket: DeskTicket; replyMessageId: string | null }
  | { status: "already_approved"; ticket: DeskTicket }
  /** The Relay reply is already logged (a retried webhook): nothing written. */
  | { status: "duplicate" }
  | { status: "not_found" }
  /** Settled another way: nothing written. */
  | { status: "answered" }
  | { status: "ignored" };

/** `TicketStore.ignoreHeldConversation`'s outcome. */
export type IgnoreHeldConversationOutcome = "ignored" | "approved" | "answered" | "not_found" | "duplicate";

/** `TicketStore.appendClientText`'s outcome. */
export type AppendClientTextResult =
  | { status: "appended"; messageId: string; previousStatus: TicketStatus }
  | { status: "duplicate" }
  /** The number is no longer saved to the Ticket's client: nothing written; route again. */
  | { status: "rerouted" };

export interface TicketStore {
  createTicket(input: NewTicket): Promise<DeskTicket>;
  getTicket(ticketId: string): Promise<DeskTicket | null>;
  /**
   * Save a message. A repeated `externalMessageId` is not saved again;
   * the existing message comes back with `duplicate: true`.
   */
  addMessage(input: NewMessage): Promise<{ message: DeskMessage; duplicate: boolean }>;
  /**
   * A portal, email or admin reply, in one transaction: save the message and
   * bump the Ticket's last activity. With `reopens`, a Waiting-on-client or
   * Done Ticket reopens to Open, decided from its state at write time (not
   * an earlier read), so a Done committed meanwhile is reopened rather than
   * kept. A repeated `externalMessageId` saves nothing (`duplicate`).
   * Returns null when the Ticket doesn't exist.
   */
  postTicketReply(input: {
    ticketId: string;
    authorId: string;
    visibility: TicketMessageVisibility;
    channel: TicketChannel;
    body: string;
    externalMessageId: string | null;
    at: string;
    reopens: boolean;
  }): Promise<{
    messageId: string;
    duplicate: boolean;
    /** The Ticket's state when the reply was written. */
    previousStatus: TicketStatus;
    reopened: boolean;
  } | null>;
  attachFiles(input: AttachFilesInput): Promise<void>;
  /**
   * Apply a patch. With `expectedStatus`, only applies if the Ticket is still
   * in that state (so a race can't apply a change twice); with
   * `expectedRevision`, only if the Ticket hasn't changed at all since it
   * was read. Returns whether the patch was applied.
   */
  updateTicket(
    ticketId: string,
    patch: TicketPatch,
    options?: { expectedStatus?: TicketStatus; expectedRevision?: string },
  ): Promise<boolean>;
  /**
   * Who client emails go to: the organization's portal members plus its
   * primary contact email (a client never invited to the portal has only
   * that), deduplicated ignoring case. Only portal members can reply by
   * email (inbound email accepts members alone), so the primary contact
   * is listed apart unless it is also a member's address.
   */
  listClientEmails(organizationId: string): Promise<ClientEmailRecipients>;

  /** The client contact a mobile number (E.164) is saved to, if any. */
  findContactByPhone(phoneE164: string): Promise<TextContact | null>;
  /** The organization's Ticket with the most recent activity, any state. */
  findLatestTicket(organizationId: string): Promise<DeskTicket | null>;
  /**
   * A saved client's text that doesn't join a Ticket by the caller's read
   * becomes a held text, in one transaction (`desk_hold_client_text`):
   * claim its provider message ID, then add it to the client's waiting
   * held conversation, or start one (its `H` number comes from the
   * database). Under the number's lock it first checks the number is still
   * saved to `organizationId` (`rerouted` otherwise), and under the
   * client's intake lock it re-makes the decision: a Ticket active since
   * `joinSince` means `join` (nothing written), then a conversation in
   * state `held` is joined, else a new one starts. `duplicate` when the ID
   * was already claimed. Opens no Ticket.
   */
  holdClientText(input: {
    claim: InboundTextClaim;
    organizationId: string;
    body: string;
    joinSince: string;
  }): Promise<HoldClientTextResult>;
  /** A held conversation's texts, oldest first. */
  listHeldTexts(heldConversationId: string): Promise<HeldText[]>;
  /** The held texts of the conversation approved into this Ticket, oldest first (none if it wasn't). */
  listHeldTextsForTicket(ticketId: string): Promise<HeldText[]>;
  /**
   * Approve a held conversation into one Text Ticket, in one transaction
   * (`desk_approve_held_conversation`): with a Relay reply's `claim`, its
   * log row (outcome `approved`) is written first, so `duplicate` (nothing
   * written) when it is already logged. In state `held`, it opens a Text
   * Ticket (Channel text, no author) from the oldest held text (`titles`
   * gives each held text's Ticket title), adds the rest as client messages,
   * links each text's inbound claim (the oldest as the opener), posts
   * Kyle's `reply` as his public message if he wrote one, marks the
   * conversation approved with the Ticket (and `settledBy`), and records
   * the Ticket's `approval` follow-up. Without a `claim` (an admin
   * approval) the follow-up owes no numbered alert. Returns the new Ticket
   * (no read after the commit). An already approved conversation returns
   * its Ticket (`already_approved`; with a claim, the claim is logged) and
   * opens nothing. `answered` and `ignored` write nothing.
   */
  approveHeldConversation(input: {
    heldConversationId: string;
    claim: RelayReplyClaim | null;
    settledBy: string | null;
    titles: Record<string, string>;
    reply: { authorId: string; body: string } | null;
    at: string;
  }): Promise<ApproveHeldConversationResult>;
  /**
   * A carrier keyword, in one transaction: claim its provider message ID
   * and, unless `consent` is null (HELP), append its keyword row to the
   * consent and opt-out record (`sms_consents`; never updates or deletes
   * earlier rows). Returns false, writing nothing, when already claimed.
   */
  recordTextKeyword(input: {
    claim: InboundTextClaim;
    consent: Omit<TextKeywordConsent, "phoneE164" | "occurredAt"> | null;
  }): Promise<boolean>;
  /**
   * A client text joins a Ticket, in one transaction: claim its provider
   * message ID, save it as a public client message linked to the claim,
   * bump the Ticket's last activity and reopen it if it was Waiting on
   * client or Done (`statusAfterReply`). Under the number's lock it first
   * checks the number is still saved to `organizationId` (the Ticket's
   * client). Writes nothing and returns `duplicate` when the ID was
   * already claimed (a retried webhook never posts twice), or `rerouted`
   * when the number was removed or moved to another client since the
   * caller's lookup.
   */
  appendClientText(input: {
    claim: InboundTextClaim;
    organizationId: string;
    ticketId: string;
    body: string;
  }): Promise<AppendClientTextResult>;
  /**
   * The number that most recently texted about this Ticket. For reads
   * only: a text to it must be authorized with `authorizeClientText`.
   */
  findTextNumberForTicket(ticketId: string): Promise<string | null>;
  /**
   * Authorize a text to a Ticket's client, in one transaction
   * (`desk_authorize_client_text`): under the number's lock, the number
   * that last texted about the Ticket must still be saved to
   * `organizationId` (the Ticket's client) with texting on and not opted
   * out, and the send is recorded. A reassignment, removal, texting-off or
   * STOP lands wholly before or after it, never between the checks.
   */
  authorizeClientText(input: {
    ticketId: string;
    organizationId: string;
    kind: "reply" | "done";
    at: string;
  }): Promise<ClientTextAuthorization>;
  /**
   * Re-check an authorized text right before the gateway call, under the
   * same per-number lock (`desk_confirm_client_text`): the Ticket and the
   * number are still `organizationId`'s, texting is on and the number
   * hasn't opted out. `confirmed` turns the row into a short reservation
   * (Client setup can't remove the number or turn its texting off until
   * the result is recorded, or for 60 seconds); anything else means don't
   * send, and email instead.
   */
  confirmClientText(input: { outboundId: string; organizationId: string }): Promise<ClientTextConfirmation>;
  /** Record what became of an authorized text (Twilio's SID, or null: not sent). */
  recordClientTextResult(outboundId: string, providerMessageId: string | null): Promise<void>;
  /**
   * Authorize Kyle's SMS answer to a held conversation, in one transaction
   * (`desk_authorize_held_answer`), with the same checks as
   * `authorizeClientText`: the number that last texted in the conversation
   * must still be saved to `organizationId` with texting on and not opted
   * out. The send is recorded in `outbound_client_texts` keyed by the Relay
   * reply's MessageSid, so a retry of the same reply gets `resumed` with
   * the earlier send's outcome instead of a second send; a `released` send
   * of this same conversation is checked again and authorized in place
   * (or revoked when it can't be sent now). `settled` when the
   * conversation is approved or ignored. Confirm it with `confirmClientText`.
   */
  authorizeHeldAnswer(input: {
    heldConversationId: string;
    organizationId: string;
    providerMessageId: string;
    /** Kyle's whole Relay reply and the answer in it, kept for the daily backstop. */
    replyText: string;
    body: string;
    at: string;
  }): Promise<HeldAnswerAuthorization>;
  /**
   * Give back an answer send this attempt authorized but never confirmed
   * (it failed before the gateway call): marked `released` while it is
   * still `authorized`, never removed, so the reply stays bound to its
   * conversation and its next delivery re-authorizes it there.
   */
  releaseHeldAnswer(outboundId: string): Promise<void>;
  /**
   * Record Kyle's SMS answer, in one transaction with its Relay reply log
   * row (its claim, outcome `answered`, the conversation): the answer
   * (`held_answers`, with its send) and the conversation marked `answered`
   * (if it is still `held` or `answered`). Call it only once the send was
   * confirmed, or its outcome is unknown. Returns the conversation's state
   * after the write, or null, writing nothing, when the reply is already
   * logged.
   */
  answerHeldConversation(input: {
    claim: RelayReplyClaim;
    heldConversationId: string;
    body: string;
    outboundId: string;
    /**
     * Kyle's admin profile. When the conversation was approved while the
     * answer was in flight, the answer is also posted as his public
     * message on its Ticket (never sent again), so the Ticket's history
     * is complete; with no profile it isn't posted.
     */
    authorId: string | null;
    /**
     * The admin-author lookup failed (not merely found none): if the
     * conversation is approved, nothing is written and this throws, so a
     * retry posts the answer on the Ticket.
     */
    authorLookupFailed?: boolean;
    at: string;
  }): Promise<HeldConversationState | null>;
  /**
   * The daily backstop's work: answer sends, whatever their outcome, since
   * before `before` (past the send reservation) whose Relay reply was never
   * logged, because every delivery of it died.
   */
  listStaleHeldAnswers(before: string): Promise<string[]>;
  /**
   * Settle one stale answer send in one transaction, under the reply's
   * lock, if it is still stale and unlogged (else `skipped`): one never
   * sent (`authorized` or `released`, revoked now; `revoked`; `not_sent`)
   * has its reply logged `rejected` (`held_not_sendable`), so `not_sent`;
   * one cut off mid-send is recorded as an answer, like
   * `answerHeldConversation`, so `uncertain`; one `sent` is recorded the
   * same way, so `answered`. Nothing is ever sent. `state` is the
   * conversation's state after it.
   */
  settleStaleHeldAnswer(input: {
    outboundId: string;
    before: string;
    authorId: string | null;
    at: string;
  }): Promise<
    | { status: "not_sent" | "uncertain" | "answered"; heldConversationId: string; state: HeldConversationState }
    | { status: "skipped" }
  >;
  /**
   * Kyle's answer send keyed by this Relay reply's MessageSid, if one was
   * authorized: a retry whose earlier attempt died before its log row
   * resumes against the recorded conversation instead of routing again.
   */
  findHeldAnswerSend(providerMessageId: string): Promise<{ heldConversationId: string } | null>;
  /**
   * Ignore a held conversation, in one transaction. With a Relay `claim`
   * (IGNORE or `#H7 IGNORE`) it is keyed by the reply's provider message ID,
   * checked first: `duplicate` when it is already logged (nothing changes,
   * whatever conversation the retry was routed to). Otherwise the reply's
   * log row is written with the outcome. Without a claim (the admin,
   * `settledBy`) there is no log row. A `held` conversation becomes
   * `ignored` (`ignored`; also when it already was). An `approved` or
   * `answered` one is left as it is (logged `rejected`, `held_settled`), and
   * so is a missing one (`not_found`; logged `rejected`, `unknown_held`).
   */
  ignoreHeldConversation(input: {
    heldConversationId: string;
    claim: RelayReplyClaim | null;
    settledBy: string | null;
    at: string;
  }): Promise<IgnoreHeldConversationOutcome>;
  /** A held conversation by ID. Admin-only data. */
  getHeldConversation(id: string): Promise<HeldConversation | null>;
  /** A held conversation by its `H` number (`#H7`, `#ok H7`). */
  findHeldConversationByNumber(number: number): Promise<HeldConversation | null>;

  /**
   * Whether the number is opted out now (`sms_is_opted_out`): its latest
   * keyword, or checked web form, withdrew consent. Admin-only data.
   */
  isTextOptedOut(phoneE164: string): Promise<boolean>;
  /**
   * Whether the number is saved to a contact with texting turned off in
   * Client setup. Numbers not saved to any contact are not.
   */
  isTextingDisabled(phoneE164: string): Promise<boolean>;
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
  /**
   * Claim the right to create a Ticket's Notion task, right before the
   * Notion call (`ticket_notion_task_creates`). `started`: this caller may
   * create it. `attempted`: an earlier call claimed it and never released
   * it; `taskId` is the task it made if that call kept the ID after linking
   * failed, `attemptedAt` when it claimed, `uncertainNoticed` whether Kyle
   * was already told its outcome is unknown. A claim is never re-created:
   * one Ticket gets at most one task, even when Notion's answer is lost.
   */
  startNotionTaskCreate(ticketId: string, at: string): Promise<NotionTaskCreateClaim>;
  /** Notion refused the create (nothing was made): free the claim for a retry. */
  releaseNotionTaskCreate(ticketId: string): Promise<void>;
  /** Notion made the task but linking it failed: keep its ID on the claim. */
  recordNotionTaskCreated(ticketId: string, taskId: string): Promise<void>;
  /**
   * The create's outcome is unknown (a timeout, or a claim whose request
   * died): mark it so Kyle is told once. Returns false when it was already
   * marked or the task's ID is known.
   */
  markNotionTaskCreateUncertain(ticketId: string, at: string): Promise<boolean>;
  /** Record a Ticket's new Notion task (Status To do). A Ticket has at most one. */
  saveTicketNotionTask(input: {
    ticketId: string;
    organizationId: string;
    taskId: string;
  }): Promise<void>;
  /**
   * Claim the right to reset a task in Notion, right before the remote
   * call. Applies only if the task is still at `revision` (read with it;
   * every Done or reset write bumps it), its Ticket isn't Done, the marker
   * still holds `resetPending` (the value read; null for a task marked
   * Done with no pending reopen) and no one
   * else holds a live claim (a lease longer than any request). It swaps the
   * marker for a new token and returns it, so the sync and a reopen's
   * follow-up never reset from a stale read: only the current token's
   * holder calls Notion. Returns null when someone else holds it or it
   * changed (nothing to do).
   */
  claimNotionTaskReset(
    ticketId: string,
    resetPending: string | null,
    revision: number,
  ): Promise<string | null>;
  /**
   * The claimed reset is done in Notion: record To do and clear the marker,
   * only if it still holds `token`. A client reopen while the claim was
   * live keeps the token (so nobody else can claim and race this holder's
   * Notion call) and asks for the reset again: then the marker stays
   * pending under a new token and the result is `again`. `stale`: the
   * token is no longer the task's (its lease ran out).
   */
  finishNotionTaskReset(ticketId: string, token: string): Promise<"finished" | "again" | "stale">;
  /**
   * Notion failed: give the claim up (the marker stays pending) so the next
   * sync or reopen can retry at once.
   */
  releaseNotionTaskReset(ticketId: string, token: string): Promise<void>;
  /**
   * The Notion sync's Done, in one transaction fenced on `expectedRevision`
   * (the Ticket's revision read with its task): set the Ticket to Done, add
   * the public status note, and record the task as Done. Returns the state
   * before, or null, writing nothing, when the Ticket changed since (a
   * client reopened it, say), its task has a reset pending, or it is
   * already Done. The task marker commits with the Done so that a reopen
   * landing after it can't be overwritten.
   */
  completeTicketFromNotion(input: {
    ticketId: string;
    expectedRevision: string;
    at: string;
    note: string;
  }): Promise<{ previousStatus: TicketStatus } | null>;
  /**
   * Notion tasks whose Ticket isn't Done: the ones the sync watches, each
   * with the Ticket's revision when it was read.
   */
  listNotionTasksForUnfinishedTickets(): Promise<WatchedNotionTask[]>;

  /**
   * Log a Relay alert as pending, right before it is texted to Kyle's phone
   * (admin-only). Returns its ID. Until `finishRelayAlert` records Twilio's
   * answer, it counts as Kyle's latest alert, so a plain reply can't be
   * routed by an older one while it may be on his phone.
   */
  startRelayAlert(alert: Omit<RelayAlert, "providerMessageId" | "pending">): Promise<string>;
  /**
   * Record a pending alert's outcome: Twilio's SID (sent, answerable), or
   * null (not sent: it no longer counts).
   */
  finishRelayAlert(alertId: string, providerMessageId: string | null): Promise<void>;
  /** Forget a pending alert that was never sent (Kyle's phone opted out). */
  discardRelayAlert(alertId: string): Promise<void>;
  /**
   * The most recent routable Relay alert sent at or after `since`,
   * optionally only alerts about one Ticket. Alerts Twilio accepted (a
   * non-null `providerMessageId`) and pending ones (`pending`: sent or
   * being sent, but Twilio's answer was never recorded) count; an alert
   * known not to have gone can't be answered.
   */
  findLatestRelayAlert(query: {
    since: string;
    ticketId?: string;
    /** Only held-text alerts about this held conversation (`#H7`, `#ok H7`). */
    heldConversationId?: string;
  }): Promise<RelayAlert | null>;
  /**
   * Whether any Relay alert sent at or after `since` is still pending (its
   * send was started but Twilio's answer was never recorded), about any
   * Ticket or Unmatched text. Such an alert may be on Kyle's phone, so a
   * plain reply can't safely be routed by the latest alert.
   */
  hasPendingRelayAlert(query: { since: string }): Promise<boolean>;

  /** A Ticket by its human-facing number (`#12`). */
  findTicketByNumber(number: number): Promise<DeskTicket | null>;
  /** Kyle's admin profile, the author of his Relay replies. */
  findAdminAuthor(): Promise<{ id: string; email: string } | null>;
  /**
   * The latest Business-number text that joined this Ticket as a client
   * message, found through the inbound text's direct link to its message.
   * Never the Ticket's opener: the text that opened a Text Ticket, or one a
   * `#new` split moved onto its own Ticket. For `#new` splits.
   */
  findLatestJoinedText(
    ticketId: string,
  ): Promise<{ messageId: string; body: string; fromNumber: string } | null>;
  /**
   * `#new`, in one transaction with the Relay reply's log row (its claim,
   * outcome `split`): open a Text Ticket from the joined text, move its
   * message and inbound link onto it (marking the text as that Ticket's
   * opener), note the split on both Tickets, post Kyle's `reply` there
   * if he wrote one, and record the new Ticket's follow-up. Returns the new
   * Ticket (no read after the commit), or null, writing nothing, when the
   * reply is already logged or the text is no longer a joined text on
   * that Ticket.
   */
  splitText(input: {
    claim: RelayReplyClaim;
    messageId: string;
    fromTicketId: string;
    title: string;
    reply: { authorId: string; body: string } | null;
    at: string;
  }): Promise<{ ticket: DeskTicket; replyMessageId: string | null } | null>;
  /**
   * Post Kyle's Relay reply on a Ticket, in one transaction with its log
   * row (its claim, outcome `relayed`): his public message (Channel
   * `text`), the row's `messageId`, and the Ticket's last activity. Returns
   * null, writing nothing, when the reply is already logged.
   */
  postRelayReplyMessage(input: {
    claim: RelayReplyClaim;
    ticketId: string;
    authorId: string;
    body: string;
    at: string;
  }): Promise<string | null>;
  /**
   * A Relay reply's log row by its provider message ID, if it was logged:
   * a retried webhook finds it and resumes a split's follow-up.
   */
  findRelayReply(
    providerMessageId: string,
  ): Promise<{ outcome: RelayReplyOutcome["outcome"]; ticketId: string | null } | null>;
  /**
   * Log a rejected Relay reply (it posted nothing): its claim
   * and outcome in one write, never a bare claim. Returns false, writing
   * nothing, when the reply is already logged (a retried webhook), or
   * another path claimed it. With `settles`, the answer send Twilio refused
   * is marked `not_sent` in the same transaction, before the fence.
   */
  recordRelayReply(
    claim: RelayReplyClaim,
    outcome: RelayReplyOutcome & { outcome: "rejected" },
    settles?: { outboundId: string },
  ): Promise<boolean>;
  /**
   * Kyle's IGNORE to an "[unknown]" alert, in one transaction keyed by the
   * reply's provider message ID, which is checked first: `duplicate` when
   * it is already logged (nothing changes, whatever alert the retry was
   * routed to). Otherwise its log row is written with the outcome and a
   * pending Unmatched text is dismissed: `ignored` (now or already
   * ignored), or rejected as `already_assigned` or `not_found`.
   */
  ignoreUnmatchedTextByRelay(input: {
    claim: RelayReplyClaim;
    unmatchedTextId: string;
    at: string;
  }): Promise<"ignored" | "already_assigned" | "not_found" | "duplicate">;

  // Unmatched texts (#172). Admin-only data: never shown to clients.

  /**
   * A text from a number not saved to any client, in one transaction:
   * claim its provider message ID and record it as pending. Serialized
   * with assignments of texts from the same number, it re-checks the
   * number first: `matched` (writing nothing) when it is now saved to a
   * client, e.g. an assignment saved it after the desk's lookup, so the
   * desk routes the text as a client text. `duplicate`, writing nothing,
   * when the ID was already claimed.
   */
  recordUnmatchedText(input: NewUnmatchedText): Promise<RecordUnmatchedTextOutcome>;
  getUnmatchedText(id: string): Promise<UnmatchedText | null>;
  /** Pending Unmatched texts from one number, oldest first. */
  listPendingUnmatchedTexts(fromNumber: string): Promise<UnmatchedText[]>;
  /**
   * Resolve an Unmatched text. Only applies if its outcome is still
   * `expectedOutcome`; returns whether it did.
   */
  updateUnmatchedText(
    id: string,
    patch: UnmatchedTextPatch,
    options: { expectedOutcome: UnmatchedTextOutcome },
  ): Promise<boolean>;
  /**
   * Assign a pending Unmatched text, in one transaction: save its number to
   * a contact of the client (unless already saved there), open a Text
   * Ticket from the oldest pending text from that number (`titles` gives
   * each text's Ticket title), add the rest as client messages, link their
   * inbound texts, mark them all assigned, and record the new Ticket's
   * follow-up. Returns the new Ticket (no read after the commit). Writes
   * nothing unless it returns `assigned`.
   */
  assignUnmatchedTexts(input: {
    unmatchedTextId: string;
    organizationId: string;
    contactName: string;
    titles: Record<string, string>;
    at: string;
  }): Promise<AssignUnmatchedTextsOutcome>;

  // Follow-up a new Ticket owes after its transaction (`#new`, assignment).

  /**
   * Claim a Ticket's unfinished follow-up: only when nobody holds a live
   * claim (a lease longer than any request). Returns it, or null when it is
   * done, held by someone else, or the Ticket has none.
   */
  claimTicketFollowUp(ticketId: string): Promise<TicketFollowUp | null>;
  /** A Ticket message by ID (a split's reply, to deliver on resume). */
  getMessage(messageId: string): Promise<DeskMessage | null>;
  /**
   * Record that a follow-up send (Kyle's reply to the client, or his
   * confirming alert) is about to go out. Returns false when an attempt is
   * already recorded or it was delivered, so it is never started twice.
   */
  startTicketFollowUpSend(ticketId: string, send: TicketFollowUpSend): Promise<boolean>;
  /**
   * Record a started send's outcome: `sent` marks it delivered; `failed`
   * clears the attempt, so it stays owed for the next resume.
   */
  settleTicketFollowUpSend(ticketId: string, send: TicketFollowUpSend, outcome: "sent" | "failed"): Promise<void>;
  /** Close the follow-up: nothing is owed and nothing failed. */
  markTicketFollowUpDone(ticketId: string): Promise<void>;
  /**
   * Save what triage found for a follow-up's Ticket, so a resumed follow-up
   * still gives Kyle's alert its flags and the Notion task its summary.
   */
  saveTicketFollowUpTriage(ticketId: string, triage: FollowUpTriage): Promise<void>;
  /**
   * Ticket IDs of follow-ups that are not done, that nobody holds a live
   * claim on, and that were made within `withinDays` (the daily sweep).
   */
  listUnfinishedTicketFollowUps(withinDays: number): Promise<string[]>;
}

/** Triage's output a follow-up still needs: the Notion summary and the alert flags. */
export interface FollowUpTriage {
  summary: string | null;
  flags: string[];
}

export type TicketFollowUpSend = "reply" | "kyle_alert";

export type NotionTaskCreateClaim =
  | { status: "started" }
  | { status: "attempted"; attemptedAt: string; taskId: string | null; uncertainNoticed: boolean };

/** What a new Ticket still owes after the transaction that made it. */
export interface TicketFollowUp {
  ticketId: string;
  /** `approval`: Kyle approved a held conversation into this Ticket. */
  kind: "split" | "assignment" | "approval";
  /**
   * A split: the Ticket it came from, and Kyle's reply to deliver (if any).
   * An approval: Kyle's words to deliver, or, when null, the
   * acknowledgement (`TEXT_ACKNOWLEDGEMENT`), owed the same way.
   */
  splitFromTicketId: string | null;
  replyMessageId: string | null;
  /** An assignment that newly saved the number: welcome it. */
  welcomePhone: string | null;
  /** Kyle's reply: an attempt was started (`*_attempted_at`) / it was delivered. */
  replyAttempted: boolean;
  replyDelivered: boolean;
  /**
   * Kyle's confirming alert for a split, or the numbered new-Ticket alert
   * for an approval by SMS, likewise. An admin approval owes none: it
   * starts out alerted.
   */
  kyleAlertAttempted: boolean;
  kyleAlerted: boolean;
  /** Saved once triage ran, for a resume after it. */
  triage: FollowUpTriage | null;
}

export type ClientTextAuthorization =
  | { status: "authorized"; to: string; outboundId: string }
  | {
      status: "wrong_client" | "no_number" | "not_client_number" | "texting_off" | "opted_out";
    };

export type ClientTextConfirmation =
  | { status: "confirmed"; to: string }
  | { status: "wrong_client" | "not_client_number" | "texting_off" | "opted_out" }
  /** Another attempt already confirmed or settled this row: it is left as it is. */
  | { status: "already_started" }
  /** An answer whose held conversation was approved or ignored since it was authorized. */
  | { status: "revoked" };

export type AssignUnmatchedTextsOutcome =
  | { status: "assigned"; ticket: DeskTicket; savedContact: boolean }
  | { status: "not_found" }
  | { status: "already_resolved"; outcome: Exclude<UnmatchedTextOutcome, "pending"> }
  | { status: "number_taken" };

export type RecordUnmatchedTextOutcome =
  | { status: "recorded"; unmatchedText: UnmatchedText }
  | { status: "duplicate" }
  | { status: "matched" };

export type UnmatchedTextOutcome = "pending" | "assigned" | "ignored";

/** A text to the Business number from a number not saved to any client. */
export interface UnmatchedText {
  id: string;
  /** Provider message ID (Twilio MessageSid). Admin-only. */
  providerMessageId: string;
  fromNumber: string;
  body: string;
  receivedAt: string;
  outcome: UnmatchedTextOutcome;
  /** The client it was assigned to, and the Ticket it opened or joined. */
  organizationId: string | null;
  ticketId: string | null;
  resolvedAt: string | null;
}

export type NewUnmatchedText = Pick<
  UnmatchedText,
  "providerMessageId" | "fromNumber" | "body" | "receivedAt"
>;

export type UnmatchedTextPatch = Partial<
  Pick<UnmatchedText, "outcome" | "organizationId" | "ticketId" | "resolvedAt">
>;

/** A Ticket's Notion task and the Status the desk last saw or set on it. */
export interface TicketNotionTask {
  ticketId: string;
  taskId: string;
  status: NotionTaskStatus;
  /**
   * Non-null while a client's reopen still has to set the task back to To
   * do. Written with the reopen itself, so the Notion sync never finishes
   * the reopened Ticket from the task's old Done; it identifies that
   * reopen, so clearing it never clears a newer one.
   */
  resetPending: string | null;
  /** Bumped by every Done or reset write; a reset claim is fenced on it. */
  revision: number;
}

/**
 * Client email recipients. Portal members can answer by email (inbound
 * email accepts only members); a direct contact (the primary contact email
 * of a client never invited to the portal) can't, so their email asks them
 * to text or email Kyle instead.
 */
export interface ClientEmailRecipients {
  portalMembers: string[];
  directContacts: string[];
}

/** A task the Notion sync watches, with its Ticket's revision when read. */
export interface WatchedNotionTask extends TicketNotionTask {
  ticketRevision: string;
}

/** A text from Kyle's personal phone to the Business number. */
export interface RelayReplyClaim {
  /** Provider message ID (Twilio MessageSid). Admin-only. */
  providerMessageId: string;
  body: string;
  receivedAt: string;
}

export type RelayReplyRejection =
  | "no_recent_alert"
  | "unknown_ticket"
  | "empty"
  | "nothing_to_split"
  | "no_admin_profile"
  /** The alert was about an Unmatched text: only IGNORE is accepted. */
  | "unmatched_text"
  /** IGNORE for an Unmatched text that was already assigned. */
  | "already_assigned"
  /**
   * A plain reply, bare `#ok`, `#new` or IGNORE while any Relay alert from
   * the last 7 days is still pending (its send's outcome was never
   * recorded): it may answer that alert, so it isn't routed by the latest
   * one. `#12`, `#ok H7` and `#H7 …` name their target and still work.
   */
  | "unconfirmed_alert"
  /**
   * IGNORE (or `#H7 IGNORE`) on a held conversation already approved or
   * answered: it is left as it is.
   */
  | "held_settled"
  /** `#ok` whose alert isn't a held-text alert (a Ticket or "[unknown]" alert). */
  | "not_held_alert"
  /** `#H7` or `#ok H7` naming no held conversation. */
  | "unknown_held"
  /** A reply about a held conversation Kyle ignored: nothing is sent. */
  | "held_ignored"
  /** `#ok` on a held conversation Kyle already answered: no Ticket. */
  | "held_answered"
  /**
   * Kyle's answer to a held text couldn't be texted (opted out, texting
   * off, the number moved or removed, or Twilio refused): nothing was sent
   * and the conversation stays held.
   */
  | "held_not_sendable";

/** The Relay reply log's record of what happened to a reply. */
export interface RelayReplyOutcome {
  /** `approved` and `answered` settle a held conversation (ADR-0003). */
  outcome: "relayed" | "split" | "ignored" | "approved" | "answered" | "rejected";
  reason: RelayReplyRejection | null;
  /** The Unmatched text it answered, if its alert was "[unknown]". */
  unmatchedTextId?: string | null;
  /** The held conversation it answered, if its alert was a held-text alert. */
  heldConversationId?: string | null;
  /** The Ticket it was routed to, when routing got that far. */
  ticketId: string | null;
  /** Kyle's message posted on the Ticket, if any. */
  messageId: string | null;
}

/**
 * One Relay alert: a text to Kyle's personal phone about a Ticket event, an
 * "[unknown]" alert about an Unmatched text, or a held-text alert (then
 * `ticketId` is null). It is about exactly one of them.
 */
export interface RelayAlert {
  ticketId: string | null;
  /** Set only on "[unknown]" alerts. */
  unmatchedTextId?: string;
  /** Set only on held-text alerts (`[held H7 Acme] …`). */
  heldConversationId?: string;
  /** The client message it was about; null for a new Ticket. */
  messageId: string | null;
  body: string;
  sentAt: string;
  /**
   * Set by `findLatestRelayAlert` on an alert whose send was started but
   * whose outcome was never recorded (a timeout, a lost save): it may be on
   * Kyle's phone. Routing checks `hasPendingRelayAlert`, so a plain reply
   * is rejected while any alert in the window is pending, not just this one.
   */
  pending?: boolean;
  /**
   * Provider message ID (Twilio SID); null when nothing was sent (texting
   * off or the gateway disabled). Such an alert is logged but can't be
   * answered.
   */
  providerMessageId: string | null;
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

/**
 * Every email the desk sends. The adapter renders it; the desk picks who
 * gets it. Kyle gets no Ticket emails: Relay alerts reach his phone instead.
 */
export type DeskEmail =
  | {
      /** Kyle's public reply, emailed to the client contacts. */
      kind: "reply";
      to: string[];
      audience: EmailAudience;
      ticket: DeskTicket;
      authorEmail: string;
      body: string;
    }
  | { kind: "done"; to: string[]; audience: EmailAudience; ticket: DeskTicket };

/**
 * Who an email is for. `portal`: portal members, invited to reply by email
 * or in the portal. `direct`: contacts with no portal account, whose email
 * replies would be refused, so the email asks them to text or email Kyle.
 */
export type EmailAudience = "portal" | "direct";

export interface Mailer {
  send(email: DeskEmail): Promise<void>;
}

export interface SmsGateway {
  /**
   * Send a text from the Business number. `providerMessageId` is null when
   * nothing was sent (the gateway is disabled until A2P approval). Throws
   * on failure; see `providerOutcomeUncertain` for which errors mean the
   * text may still have gone out.
   */
  send(message: { to: string; body: string }): Promise<{ providerMessageId: string | null }>;
}

export type NotionTaskStatus = "To do" | "Done";

/**
 * Tasks in the KYGR Solutions HQ Tasks database (ADR-0001). Errors thrown
 * here must not carry Ticket content; the desk logs them as-is. An error
 * whose outcome is unknown (`providerOutcomeUncertain`: a timeout, a lost
 * connection) may still have been applied by Notion.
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
  /**
   * Kyle's personal phone (E.164), where Relay alerts go and Relay replies
   * come from. Null turns Relay alerts off.
   */
  kylePersonalPhone: string | null;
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
