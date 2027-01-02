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

/**
 * What became of a Pending text (GLOSSARY.md, "Pending text"): still
 * `pending`; `answered` (Kyle replied in the conversation); `archived` (No
 * reply needed); or `converted` / `attached` (now in a Ticket). Null for a
 * text that joined a Ticket on arrival, and for outbound texts.
 */
export type PendingTextState = "pending" | "answered" | "archived" | "converted" | "attached";

/** Twilio's message status, as its status callback reports it. */
export type TextDeliveryStatus =
  | "queued"
  | "accepted"
  | "sending"
  | "sent"
  | "delivered"
  | "failed"
  | "undelivered";

/**
 * An outbound conversation row's delivery status: Twilio's, or
 * `email_fallback` for a Ticket reply that couldn't go by text and was
 * emailed instead (no MessageSid; callbacks never touch it).
 */
export type ConversationDeliveryStatus = TextDeliveryStatus | "email_fallback";

/**
 * One text in a client's text conversation (the Inbox): every
 * Business-number text to or from that client. Admin-only data.
 */
export interface ConversationMessage {
  id: string;
  conversationId: string;
  organizationId: string;
  direction: "in" | "out";
  body: string;
  fromNumber: string | null;
  toNumber: string | null;
  /** Twilio MessageSid. */
  providerMessageId: string | null;
  /** Outbound only: Twilio's latest status, applied forward only (or `email_fallback`). */
  deliveryStatus: ConversationDeliveryStatus | null;
  deliveryStatusAt: string | null;
  deliveryErrorCode: string | null;
  pendingState: PendingTextState | null;
  /** The client's consecutive pending texts share one group. */
  pendingGroupId: string | null;
  /** The Ticket the text belongs to, and its Ticket message. */
  ticketId: string | null;
  ticketMessageId: string | null;
  /** Kyle, for outbound texts. */
  authorId: string | null;
  /** Outbound: the failed text this one is a Try again of. */
  retryOfId: string | null;
  createdAt: string;
}

/** `TicketStore.receiveClientTextIntake`'s outcome. */
export type ClientTextIntakeResult =
  | {
      /** It joined the client's latest Open or Waiting-on-client Ticket. */
      status: "joined";
      /** The Ticket as it was before the text (a Waiting Ticket is now Open). */
      ticket: DeskTicket;
      previousStatus: TicketStatus;
      messageId: string;
      conversationMessageId: string;
    }
  | {
      /** No Open or Waiting Ticket: a Pending text in the conversation. */
      status: "pending";
      conversationMessageId: string;
      pendingGroupId: string;
    }
  | { status: "duplicate" }
  /** The number is no longer saved to that client: nothing written; route again. */
  | { status: "rerouted" };

export interface TicketStore {
  /**
   * Save a new Ticket together with its unfinished `new_ticket` follow-up,
   * in one transaction (production: the `tickets_record_follow_up` trigger).
   */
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
   * was read; with `expectedTriageFields`, only if its priority and
   * category still hold those values (checked in the same statement as
   * the write). A patch that moves a Ticket out of Done marks its Notion
   * task's reset as pending in the same transaction. Returns whether the
   * patch was applied.
   */
  updateTicket(
    ticketId: string,
    patch: TicketPatch,
    options?: {
      expectedStatus?: TicketStatus;
      expectedRevision?: string;
      expectedTriageFields?: Pick<DeskTicket, "priority" | "category">;
    },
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
  /**
   * A saved client's text, in one transaction (`desk_receive_client_text`):
   * under the number's lock it checks the number is still saved to
   * `organizationId` (else `rerouted`), claims the MessageSid (else
   * `duplicate`), and under the client's intake lock decides where it
   * goes. If the client has an Open or Waiting-on-client Ticket, it joins
   * the most recently active one: a public client message, linked to the
   * claim, with last activity bumped and Waiting reopened to Open. A Done
   * Ticket is never joined. Otherwise it is a Pending text, in the same
   * pending group as the client's other pending texts. Either way it is
   * saved in the client's text conversation (one per organization) and
   * the claim links to it. Writes nothing unless `joined` or `pending`.
   */
  receiveClientTextIntake(input: {
    claim: InboundTextClaim;
    organizationId: string;
    /** The Business number it was sent to, when the provider says. */
    toNumber: string | null;
    body: string;
  }): Promise<ClientTextIntakeResult>;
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
   * Claim a (non-keyword) text from Kyle's personal phone by its provider
   * message ID in `inbound_texts`, linked to nothing. Returns false,
   * writing nothing, when already claimed (a retried webhook).
   */
  claimKylePhoneText(claim: InboundTextClaim): Promise<boolean>;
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
   * Record what became of an authorized Ticket reply text, in one
   * transaction (`desk_record_ticket_reply_text`): the authorization's
   * outcome as `recordClientTextResult` does, and, when it was sent, an
   * outbound text in the client's conversation with its MessageSid, status
   * `queued`, the Ticket and the Ticket message.
   */
  recordTicketReplyText(input: {
    outboundId: string;
    providerMessageId: string | null;
    ticketId: string;
    ticketMessageId: string;
    organizationId: string;
    body: string;
    authorId: string;
    /** The Business number it went out from. */
    fromNumber: string;
    at: string;
  }): Promise<void>;
  /**
   * A Text Ticket reply that couldn't go by text was emailed instead: save
   * it in the client's conversation as an outbound row with status
   * `email_fallback` (no MessageSid), linked to the Ticket message. Once
   * per Ticket message.
   */
  recordTicketReplyEmailFallback(input: {
    ticketId: string;
    ticketMessageId: string;
    organizationId: string;
    body: string;
    authorId: string;
    at: string;
  }): Promise<void>;
  /**
   * Apply a Twilio status callback to the outbound text with that
   * MessageSid, forward only (`desk_record_text_delivery`, row-locked):
   * queued/accepted/sending < sent < failed/undelivered < delivered.
   * `stale` (nothing written) when it isn't ahead of the saved status.
   * `staged` when no outbound text has that SID yet (Twilio can post
   * before the desk saves the SID): it is kept, forward only, and applied
   * when the SID is saved (`finishConversationReply`,
   * `recordTicketReplyText`).
   */
  applyTextDeliveryStatus(input: {
    providerMessageId: string;
    status: TextDeliveryStatus;
    errorCode: string | null;
    at: string;
  }): Promise<"applied" | "stale" | "staged">;
  /**
   * Delete statuses staged (`text_delivery_early_statuses`) before
   * `cutoff` that no text picked up. Returns how many were deleted.
   */
  deleteStagedTextDeliveriesBefore(cutoff: string): Promise<number>;
  /**
   * Claim a Try again of a failed or undelivered outbound text, in one
   * transaction (`desk_start_text_retry`) under the client's intake lock
   * and the row's lock: a new outbound row with the same body, to the same
   * number, with `retryOfId` set (and the same Ticket, if any). A text
   * already retried returns that retry (`duplicate`). The number must
   * still be saved to the client with texting on and not opted out. Finish
   * it with `finishConversationReply`.
   */
  startTextRetry(input: {
    organizationId: string;
    conversationMessageId: string;
    authorId: string;
    /** The Business number it goes out from. */
    fromNumber: string;
    at: string;
  }): Promise<TextRetryClaim>;
  /**
   * Re-check a claimed quick reply or Try again right before the gateway
   * call (`desk_confirm_conversation_text`), under the number's lock and
   * row lock: the number is still saved to `organizationId` with texting
   * on and not opted out. `confirmed` makes the claim a short reservation
   * (Client setup can't remove the number or turn its texting off until
   * the claim is finished, or for 60 seconds); `not_retryable` (a Try
   * again whose original, under its row lock, is no longer failed or
   * undelivered) withdraws the retry's claim; anything else means don't
   * send (finish it `not_sent`).
   */
  confirmConversationText(input: {
    conversationMessageId: string;
    organizationId: string;
  }): Promise<ConversationTextConfirmation>;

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
   * died): mark it, after telling Kyle, so he is told once. Returns false when it was already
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
   * (admin-only). Returns its ID; `finishRelayAlert` records Twilio's answer.
   */
  startRelayAlert(alert: Omit<RelayAlert, "providerMessageId">): Promise<string>;
  /** Record a pending alert's outcome: Twilio's SID (sent), or null (not sent). */
  finishRelayAlert(alertId: string, providerMessageId: string | null): Promise<void>;
  /** Forget a pending alert that was never sent (Kyle's phone opted out). */
  discardRelayAlert(alertId: string): Promise<void>;

  // Relay alert deliveries: one record per alert that no follow-up retries.

  /**
   * Record an alert as `sending` (attempt 1) right before it is sent.
   * `claimed` is false, writing nothing, when its subject already has a
   * record; `delivery` is then that record.
   */
  startRelayDelivery(alert: RelayAlertDraft, at: string): Promise<{ claimed: boolean; delivery: RelayDelivery }>;
  /**
   * Take an `owed` delivery for one more attempt (it becomes `sending`).
   * Null when it isn't owed any more or someone else took it.
   */
  claimRelayDelivery(deliveryId: string, at: string): Promise<RelayDelivery | null>;
  /** Record how that attempt ended. Applies only while that attempt is `sending`. */
  finishRelayDelivery(
    delivery: Pick<RelayDelivery, "id" | "attempts">,
    outcome: RelayDeliveryOutcome,
    at: string,
  ): Promise<void>;
  /** `owed` deliveries made since `createdAfter`, oldest first. */
  listOwedRelayDeliveries(createdAfter: string, limit: number): Promise<RelayDelivery[]>;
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
   * Assign a pending Unmatched text, in one transaction
   * (`desk_assign_unmatched_texts_to_conversation`): save its number to a
   * contact of the client (unless already saved there), then move every
   * pending Unmatched text from that number, oldest first, into the
   * client's text conversation as Pending texts (in the client's current
   * pending group, or a new one), link their inbound texts to them and
   * mark them all assigned. No Ticket opens. Serialized with the number's
   * texts and the client's intake, so a text arriving meanwhile is
   * either moved or routed as a client text. Writes nothing unless it
   * returns `assigned`.
   */
  assignUnmatchedTexts(input: {
    unmatchedTextId: string;
    organizationId: string;
    contactName: string;
    at: string;
  }): Promise<AssignUnmatchedTextsOutcome>;

  // Follow-up a new Ticket owes after its transaction.

  /**
   * Claim a Ticket's unfinished follow-up: only when nobody holds a live
   * claim (a lease longer than any request). Returns it, or null when it is
   * done, held by someone else, or the Ticket has none.
   */
  claimTicketFollowUp(ticketId: string): Promise<TicketFollowUp | null>;
  /** Close the follow-up: nothing is owed and nothing failed. */
  markTicketFollowUpDone(ticketId: string): Promise<void>;
  /**
   * Save what triage found for a follow-up's Ticket, so a resumed follow-up
   * still gives the Notion task its summary.
   */
  saveTicketFollowUpTriage(ticketId: string, triage: FollowUpTriage): Promise<void>;
  /**
   * Record that a follow-up's Relay alert is about to be sent. Returns false,
   * recording nothing, when an earlier attempt is recorded or it is settled.
   */
  startTicketFollowUpAlert(ticketId: string): Promise<boolean>;
  /**
   * Record how that attempt ended: `settled` (never sent again) or `failed`
   * (nothing went out, so the attempt is cleared and the alert stays owed).
   */
  settleTicketFollowUpAlert(ticketId: string, outcome: "settled" | "failed"): Promise<void>;
  /**
   * Whether the Relay alert log holds an alert about the new Ticket itself
   * (no message) that Twilio took. A pending one doesn't count: the
   * follow-up's own attempt mark covers any of its sends that may have
   * gone out.
   */
  hasNewTicketAlert(ticketId: string): Promise<boolean>;
  /** What a `new_ticket` follow-up triages with when it is resumed. */
  getNewTicketTriageContext(ticket: DeskTicket): Promise<NewTicketTriageContext>;
  /**
   * Ticket IDs of assignment, convert and `new_ticket` follow-ups that are not done, that nobody
   * holds a live claim on, and that were made within `withinDays` (the
   * daily sweep). Rows of the retired `split` kind are never listed.
   */
  listUnfinishedTicketFollowUps(withinDays: number): Promise<string[]>;

  // Inbox quick replies and pending actions (#187). Admin-only data.

  /**
   * Claim Kyle's quick reply in a client's conversation, in one
   * transaction (`desk_start_conversation_reply`) under the client's intake
   * lock: a `requestId` already claimed is a double-submit (`duplicate`,
   * nothing new written). Otherwise the reply goes to the number that last
   * texted in the conversation; it must still be saved to the client with
   * texting on and not be opted out. A `claimed` reply is saved as an
   * outbound conversation text with no MessageSid yet.
   */
  startConversationReply(input: {
    organizationId: string;
    requestId: string;
    body: string;
    authorId: string;
    /**
     * The number the reply box showed. When another number has texted
     * since, nothing is claimed (`number_changed`). Null skips the check.
     */
    expectedTo: string | null;
    /** The Business number it goes out from. */
    fromNumber: string;
    at: string;
  }): Promise<ConversationReplyClaim>;
  /**
   * Record what became of a claimed reply (`desk_finish_conversation_reply`):
   * `sent` saves Twilio's MessageSid with status `queued` (or a status
   * Twilio posted before it, see `applyTextDeliveryStatus`); `sent` and
   * `uncertain` (it may have gone out) mark the client's Pending texts
   * received up to the reply as answered, together; `not_sent` removes the
   * claim, so the same request can try again.
   */
  finishConversationReply(input: {
    conversationMessageId: string;
    outcome: "sent" | "uncertain" | "not_sent";
    providerMessageId: string | null;
    at: string;
  }): Promise<void>;
  /**
   * No reply needed: archive a pending group's texts still `pending`, as a
   * conditional update. `already_handled` when none were left pending (a
   * double-submit, or a reply or convert got there first).
   */
  archivePendingGroup(input: {
    organizationId: string;
    pendingGroupId: string;
  }): Promise<"archived" | "already_handled" | "not_found">;

  // Convert to Ticket and Add to Ticket (#188). Admin-only data.

  /**
   * A pending group's inbound texts, oldest first (whatever their state),
   * or an empty list when the client has no such group. A read only: the
   * convert and attach transactions decide again under the client's lock.
   */
  listPendingGroupTexts(input: {
    organizationId: string;
    pendingGroupId: string;
  }): Promise<ConversationMessage[]>;
  /**
   * Convert to Ticket, in one transaction (`desk_convert_pending_texts`)
   * under the client's intake lock: the group's texts that are in no
   * Ticket yet (pending, answered or archived) open a Text Ticket with no
   * author. The oldest is its opener (title `title`, description its
   * body); the rest are public client messages. Each text's claim links
   * to the Ticket (so Kyle's replies are texted back), the texts are
   * marked `converted`, and the Ticket's `convert` follow-up (triage, the
   * Notion task) is recorded. Returns the new Ticket (no read after the
   * commit). `already_in_ticket` when nothing in the group was left to
   * convert (a double-submit, or Add to Ticket got there first).
   */
  convertPendingGroup(input: {
    organizationId: string;
    pendingGroupId: string;
    title: string;
    at: string;
  }): Promise<PendingGroupConversion>;
  /**
   * The bodies of the texts Convert moved into `ticketId`, oldest first
   * (the opener, then the rest). Texts that joined or were added to the
   * Ticket later, and Kyle's replies, are left out.
   */
  listConvertedTexts(ticketId: string): Promise<string[]>;
  /**
   * Add to Ticket, in one transaction (`desk_attach_pending_texts`) under
   * the client's intake lock: the group's texts in no Ticket yet join
   * `ticketId` (which must be this client's) as public client messages,
   * marked `attached`, with their claims linked. The Ticket's last activity
   * is bumped, and a Waiting-on-client or Done Ticket reopens to Open (a
   * Done one also marks its Notion task's reset pending, as a client
   * message does). `already_in_ticket` when nothing was left to attach.
   */
  attachPendingGroup(input: {
    organizationId: string;
    pendingGroupId: string;
    ticketId: string;
    at: string;
  }): Promise<PendingGroupAttachment>;
}

/** `TicketStore.convertPendingGroup`'s outcome. */
export type PendingGroupConversion =
  | { status: "converted"; ticket: DeskTicket }
  /** Every text in the group is in a Ticket already (the latest one's). */
  | { status: "already_in_ticket"; ticketId: string }
  | { status: "not_found" };

/** `TicketStore.attachPendingGroup`'s outcome. */
export type PendingGroupAttachment =
  | {
      status: "attached";
      /** The Ticket as it was before (its state then is `previousStatus`). */
      ticket: DeskTicket;
      previousStatus: TicketStatus;
    }
  | { status: "already_in_ticket"; ticketId: string }
  | { status: "not_found" }
  /** No such Ticket, or it is another client's. */
  | { status: "ticket_not_found" };

/**
 * What became of an earlier claim of the same request: `sent` (it has
 * Twilio's MessageSid), `in_flight` (claimed under a minute ago and not
 * finished: it may be sending now), or `unknown` (no MessageSid: it timed
 * out, or its request died before recording what happened).
 */
export type ClaimSendState = "sent" | "in_flight" | "unknown";

/** `TicketStore.startConversationReply`'s outcome. */
export type ConversationReplyClaim =
  | { status: "claimed"; conversationMessageId: string; to: string }
  /** The same request was claimed before (a double-submit). */
  | {
      status: "duplicate";
      conversationMessageId: string;
      to: string | null;
      providerMessageId: string | null;
      sendState: ClaimSendState;
    }
  /** The requestId was used for a different text, or by another client. */
  | { status: "conflict" }
  /** Another number texted since the reply box showed `expectedTo`; `to` is where it would go now. */
  | { status: "number_changed"; to: string }
  /** No client text yet, or the number that last texted isn't saved to the client now. */
  | { status: "no_number" }
  | { status: "opted_out"; to: string }
  | { status: "texting_off"; to: string };

/** `TicketStore.confirmConversationText`'s outcome. */
export type ConversationTextConfirmation =
  | { status: "confirmed"; to: string }
  /** The number isn't saved to the client now (removed, or moved to another client). */
  | { status: "no_number" }
  | { status: "texting_off" }
  | { status: "opted_out" }
  /** The claim is gone or already finished. */
  | { status: "not_found" }
  /**
   * A Try again whose original is no longer failed (a late `delivered`
   * callback): the retry's claim was withdrawn (deleted), so don't send.
   */
  | { status: "not_retryable" };

/** `TicketStore.startTextRetry`'s outcome. */
export type TextRetryClaim =
  | { status: "claimed"; conversationMessageId: string; to: string; body: string }
  /** It was retried already (a double-submit): nothing new was written. */
  | { status: "duplicate"; conversationMessageId: string; sendState: ClaimSendState }
  /** No such outbound text for this client. */
  | { status: "not_found" }
  /** It hasn't failed (or isn't a text): nothing to retry. */
  | { status: "not_failed" }
  | { status: "no_number" }
  | { status: "opted_out"; to: string }
  | { status: "texting_off"; to: string };

/** Triage's output a follow-up still needs: the Notion summary and the alert flags. */
export interface FollowUpTriage {
  summary: string | null;
  flags: string[];
}

export type NotionTaskCreateClaim =
  | { status: "started" }
  | { status: "attempted"; attemptedAt: string; taskId: string | null; uncertainNoticed: boolean };

/** What a new Ticket still owes after the transaction that made it. */
export interface TicketFollowUp {
  ticketId: string;
  /**
   * `assignment`: an Unmatched assignment. `convert`: Convert to Ticket (no
   * welcome text). `new_ticket`: any other new Ticket (Portal, Logged), the
   * only kind that owes Kyle a Relay alert.
   */
  kind: "assignment" | "convert" | "new_ticket";
  /** An assignment that newly saved the number: welcome it. */
  welcomePhone: string | null;
  /** Saved once triage ran, for a resume after it. */
  triage: FollowUpTriage | null;
  /**
   * The new Ticket's Relay alert. `attempted`: a send started and its
   * outcome was never recorded, so it may have gone out.
   */
  kyleAlert: "owed" | "attempted" | "settled";
}

export interface NewTicketTriageContext {
  billingType: BillingType | null;
  /** Names of the files the Ticket was opened with. */
  attachmentNames: string[];
}

export type ClientTextAuthorization =
  | { status: "authorized"; to: string; outboundId: string }
  | {
      status: "wrong_client" | "no_number" | "not_client_number" | "texting_off" | "opted_out";
    };

export type ClientTextConfirmation =
  | { status: "confirmed"; to: string }
  | { status: "wrong_client" | "not_client_number" | "texting_off" | "opted_out" };

export type AssignUnmatchedTextsOutcome =
  | {
      status: "assigned";
      /** Whether the number was newly saved here (so it gets the welcome text). */
      savedContact: boolean;
      /** How many held texts became Pending texts, and their pending group. */
      moved: number;
      pendingGroupId: string;
    }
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
   * Non-null while a reopen still has to set the task back to To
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

/**
 * One Relay alert: a text to Kyle's personal phone about a Ticket event, an
 * "[unknown]" alert about an Unmatched text, a Pending text, or a Bank
 * document that arrived (then `ticketId` is null).
 */
export interface RelayAlert {
  ticketId: string | null;
  /** Set only on "[unknown]" alerts. */
  unmatchedTextId?: string;
  /** Set only on alerts about a Pending text (no Ticket yet). */
  conversationMessageId?: string;
  /** Set only on alerts about a Bank document that arrived (no Ticket). */
  bankDocumentId?: string;
  /** The client message it was about; null for a new Ticket. */
  messageId: string | null;
  body: string;
  sentAt: string;
  /**
   * Provider message ID (Twilio SID); null when nothing was sent (texting
   * off or the gateway disabled).
   */
  providerMessageId: string | null;
}

/** A Relay alert before it is sent. */
export type RelayAlertDraft = Omit<RelayAlert, "providerMessageId" | "sentAt">;

/**
 * `sending`: an attempt is under way, or its request died mid-send, so it
 * may have gone out. `owed`: nothing went out; the daily sweep tries again.
 * `abandoned`: every attempt failed.
 */
export type RelayDeliveryState = "sending" | "owed" | "delivered" | "uncertain" | "abandoned";

export type RelayDeliveryOutcome =
  | { state: "delivered"; via: "text" | RelayFallbackChannel }
  | { state: "owed" | "uncertain" | "abandoned" };

/** Whether one Relay alert reached Kyle (`relay_alert_deliveries`). */
export interface RelayDelivery {
  id: string;
  alert: RelayAlertDraft;
  state: RelayDeliveryState;
  attempts: number;
  createdAt: string;
}

/** Where a Relay alert goes when it can't be texted. Both reach only Kyle. */
export type RelayFallbackChannel = "email" | "discord";

export interface RelayFallbackAlert {
  /** The same for every attempt at one alert, so a provider that can sends it once. */
  key: string;
  subject: string;
  text: string;
  /** The admin link. */
  url: string;
}

/**
 * Kyle's fallback channels. The adapter holds the recipients: the desk
 * can't address anyone else through it.
 */
export interface RelayFallback {
  /** The configured channels, in the order to try them. Empty when there are none. */
  readonly channels: readonly RelayFallbackChannel[];
  /** Throws on failure; see `providerOutcomeUncertain`. */
  send(channel: RelayFallbackChannel, alert: RelayFallbackAlert): Promise<void>;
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
 * gets it. Kyle gets none of these: Relay alerts reach his phone, or
 * `RelayFallback` when they can't be texted.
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

export interface OutboundSms {
  to: string;
  body: string;
  /**
   * Where Twilio posts the text's delivery status (StatusCallback). Set on
   * texts the conversation records (quick replies, Ticket replies, Try
   * again); unset, Twilio posts none.
   */
  statusCallbackUrl?: string;
}

export interface SmsGateway {
  /**
   * Send a text from the Business number. `providerMessageId` is null when
   * nothing was sent (the gateway is disabled until A2P approval), and
   * only then: an accepted send whose answer has no usable MessageSid
   * throws an uncertain error. Throws on failure; see `providerOutcomeUncertain` for which errors mean the
   * text may still have gone out.
   */
  send(message: OutboundSms): Promise<{ providerMessageId: string | null }>;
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
  /**
   * What to analyze in place of `ticket.description`: every text of the
   * Pending group a converted Ticket was opened from.
   */
  description?: string;
  billingType: BillingType | null;
  attachmentNames: string[];
}

export interface TriageAnalysis {
  triage: TicketTriage;
  /** Scope the model judged against, when the adapter could supply one. */
  hasScope: boolean;
}

/**
 * What one analysis came to: the analysis; `null` when triage is off
 * (nothing to retry); `"failed"` when it ran and failed (a follow-up stays
 * open and tries again).
 */
export type TriageOutcome = TriageAnalysis | "failed" | null;

/**
 * Analyze a new Ticket. A throw counts as `"failed"`; the desk tolerates
 * every outcome. `abortSignal` fires when the desk stops waiting.
 */
export interface Triage {
  analyze(request: TriageRequest, abortSignal?: AbortSignal): Promise<TriageOutcome>;
}

export interface Clock {
  now(): Date;
}

export interface DeskConfig {
  /** Kyle's notification addresses (CONTACT_EMAIL / CRM_ADMIN_EMAILS). */
  adminEmails: string[];
  /**
   * Kyle's personal phone (E.164), where Relay alerts go. His texts to the
   * Business number get one auto-answer, never relayed. With null, Relay
   * alerts go straight to the fallback.
   */
  kylePersonalPhone: string | null;
  /** The site's absolute URL (`NEXT_PUBLIC_SITE_URL`), for admin links in alerts. */
  siteUrl: string;
  /**
   * The Business number (E.164) Kyle's texts go out from, recorded as an
   * outbound text's `from_number` (an assigned Unmatched text has no
   * `to_number` to copy it from).
   */
  businessNumber: string;
}

export interface DeskPorts {
  store: TicketStore;
  mailer: Mailer;
  sms: SmsGateway;
  /** Absent: no fallback for Relay alerts. */
  relayFallback?: RelayFallback;
  notion: NotionTasks;
  triage: Triage;
  clock: Clock;
  config: DeskConfig;
}
