_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for Tickets, AI triage, logged tickets, Notion sync, and logging._

## Tickets and AI triage

Every Ticket event goes through the ticket desk (`src/lib/ticketDesk/`). It
owns the Ticket state and notification rules; routes only authenticate,
validate input, and call a desk entry point (`createPortalTicket`,
`receiveClientText`, `receiveKylePhoneText`, `createLoggedTicket`,
`recordClientReply`, `recordKyleReply`, `setTicketState`, `syncNotionTasks`,
`resumeUnfinishedFollowUps`, `sendText`, `welcomeContactNumber`,
`retryFailedRelayAlerts`, `resendWelcomeText`, `assignUnmatchedText`, `ignoreUnmatchedText`, and for
the Inbox `replyInConversation`, `dismissPendingTexts`,
`convertPendingTexts`, `attachPendingTexts`, `retryText` and
`recordTextDelivery`). Do not add state or
email rules to a route. The desk depends only on its ports (`ports.ts`: Ticket
store, SMS gateway, mailer, Notion tasks, triage, clock). Production adapters
are in `production.ts` (the SMS gateway is Twilio, `src/lib/twilio.ts`, and
only logs unless `SMS_GATEWAY_MODE=live`; Notion tasks use
`src/lib/notionTasks.ts`);
in-memory fakes in `testing.ts` are the shared test fixtures. Desk tests seed
the fakes, fire an event, and assert outcomes (Ticket state, emails and their
recipients, texts sent, Relay alert log, triage result), never which port
was called. Extend the fakes
rather than writing new ones.

The inbound email webhook (`/api/email/inbound`, `src/lib/inboundReply.ts`)
maps each desk outcome explicitly (`inboundWebhookAnswer`): only `posted`
and `duplicate` are `ok`; an unknown sender, non-member, missing Ticket or
`invalid_attachments` is `ok: false` (still 200, since a retry would be
refused the same way); a thrown error is 500 so Resend retries. A posted
reply whose upload failed reports `attachments: 0` and
`attachmentsFailed`. Attachment download failures are logged with
`errorSummary` only.

A portal or email reply's attachments are checked against the per-reply
limits (`validateAttachmentSelection`) before anything commits. If the
upload fails after the reply commits, the reply's follow-up (Notion reopen,
Relay alert, delivery) still runs; the failure is logged without content
and the reply route answers `201` with an `attachmentError` for the files
alone. A new Portal Ticket works the same way (`createPortalTicket`):
invalid files are a `400` with nothing saved; a failed upload after the
Ticket is saved still schedules triage, the Relay alert and the Notion
task, and `POST /api/crm/tickets` answers `201` with the `ticketId` and an
`attachmentError` (`newTicketAttachmentsFailedMessage`). The form then
opens the Ticket with `?attachments=failed`, which shows that message, so
the client never resubmits and duplicates the Ticket.

Every Ticket and Ticket message records its Channel (`portal`, `email`,
`text`, or `logged`). Only the desk picks it: an insert by a client
connection (`anon` or `authenticated`, e.g. through the member insert
policies) is forced to `portal` by a BEFORE INSERT trigger
(`force_client_channel`), so a client can't pick `logged` and silence
every message to them; service-role writes keep what they set. Tickets
also have a human-facing `number`, which only the database assigns and
which never changes: a BEFORE INSERT trigger (`assign_ticket_number`,
security definer, `tickets_number_seq`) overwrites any supplied value on
every insert, and a BEFORE UPDATE trigger (`keep_ticket_number`) rejects
any change. No role but the owner has any privilege on the sequence (not
even `service_role`), and nobody has UPDATE on `tickets.number`: table
UPDATE is replaced by column-level UPDATE on every other column, so a
column added to `tickets` later needs its own
`grant update (col) ... to authenticated, service_role`. Never insert or
set `number` from code.
`tickets.created_by` is null for Tickets with no client author (Text and
Logged).

## Logged tickets

A Logged ticket (Channel `logged`) is one Kyle creates from a text sent to his
personal phone. It is silent: every client-facing send, email or text, must
check `messagesClient(channel)` in `src/lib/ticketDesk/rules.ts`, so no
reply delivery (email or SMS) or Done notice reaches the
client, including a Done set from Notion. It is still triaged, gets a Notion
task through the desk's `startNotionTask` (its task ID is saved like any
other Ticket's), and shows in the client's portal history. Both run as a
durable follow-up, and a resume keeps the same rules: no Relay alert and
no message to the client. Kyle logs one from
the admin quick-add screen, `/admin/tickets/new`, opened directly or through
the Android share sheet (see Admin workspace).

A Ticket is Open, Waiting on client, or Done (`src/lib/ticketStatus.ts`;
see GLOSSARY.md). Admin may set any of the three. A public client reply on a
Waiting-on-client or Done Ticket reopens it to Open (`statusAfterReply` in
`src/lib/ticketDesk/rules.ts`). The only status message a client gets is one Done
notice when a Ticket moves to Done (a text for Text Tickets, otherwise an
email). Nothing nudges or
auto-resolves Tickets. The portal's open view is Open plus Waiting on client.

New client tickets are triaged after creation (the desk's `followUp`, run with
Next's `after()`). AI may add an internal-only analysis note, raise priority,
infer category, and add flags to Kyle's first Relay alert. A triage failure must not block
ticket creation. The triage port reports a failure (`"failed"`, or a throw)
apart from triage being off (`null`), so a durable follow-up retries only
the failure (see "Inbox" in `docs/domain/texting.md`). The desk waits at
most 20 seconds for the model (`TRIAGE_TIMEOUT_MS`). After that it aborts
the call, ignores any later answer and counts triage as failed, so the
Relay alert and the Notion task still go out and a later resume triages
again. Every new Ticket's triage, Relay alert and Notion task run as such
a follow-up, recorded in the same transaction as the Ticket. For a Ticket opened
by Convert, triage reads every text of the Pending group that moved into
it, so the Notion summary covers more than the first text. Every Ticket
opens with normal priority and no category, so any other value before
triage is Kyle's and is kept, on the first run and on a resume: triage
raises only an untouched priority and fills only a blank category, however
confident the model is. It reads both fields again after the model answers
and writes only if they still hold what it read (`expectedTriageFields` on
`updateTicket`, checked in the same statement), deciding again up to three
times when Kyle edits in between. The note and the Relay alert flags show
what was saved. Never return internal notes to a client. The editable rubric
is `src/data/knowledge/ticket-triage.md`.

### Notion sync

Per ADR-0001, each new Ticket gets one task in the KYGR Solutions HQ Tasks
database (`src/lib/notionTasks.ts`, plain `fetch`): Name is the Ticket title,
Status (a select) is To do, Client relates to the organization's Notion Client
page, and Notes holds the triage summary and the admin Ticket link. The desk
creates it in `finishFollowUp`, the shared follow-up every new Ticket runs
(Portal, Logged and Text). A Ticket saved through `createTicket` gets that
follow-up from a database trigger; any new Ticket entry point must record
one in the same transaction and run it the same way. A Ticket
gets at most one task, even when Notion's answer is lost: the create is
claimed in `ticket_notion_task_creates` right before the call, and the claim
is given back only when Notion refused it. The client's Notion link is read
before the claim is taken, so a failed read leaves no claim and a later run
can still create the task. A task made whose link
(`ticket_notion_tasks`) failed to save keeps its ID on the claim and is
linked by a later run, never created again. A timeout, or a claim past the
10-minute lease with no task ID, is unknown: the desk never creates again
and tells Kyle once to check Notion. Like a Relay alert, that notice is
texted, or sent by email or Discord when it can't be texted (see "When a
Relay alert can't be texted" in `docs/domain/texting.md`). The claim is
marked as noticed (`uncertain_at`) only after the notice is sent. If it
definitely reached Kyle on no channel, including when none is configured,
the claim stays unmarked and the follow-up stays open, so a later run
sends it. A notice that may have gone out (a timeout) counts as sent. If
marking fails after the send, a later run may tell him again. A client
message on a Done Ticket (a portal or email reply, or a text that reopens it)
sets the task back to To do, and so does Kyle moving a Done Ticket to Open
or Waiting on client in the admin. Nothing else syncs.

Done comes back by polling, not a webhook: `GET /api/cron/notion-sync`
(Vercel Cron in `vercel.json`, `Authorization: Bearer $CRON_SECRET`, checked by
`src/lib/cronAuth.ts`) runs the desk's `syncNotionTasks`, which sets a Ticket
whose task is Done to Done and sends the single Done notice. The Done is
fenced on the Ticket's `updated_at` read with the task: a Ticket that
changed since (reopened by a client message, say) is left for the next run.
The Done, its status note and the task's Done marker
(`ticket_notion_tasks.notion_status`) commit together
(`desk_complete_ticket_from_notion`) before the notice goes out, so a
client reply while the notice is sending reopens the Ticket and resets the
marker, and nothing later in the run overwrites that. Every reopen of
a Done Ticket marks the task's reset as pending
(`ticket_notion_tasks.reset_pending`, a token for that reopen) in the same
transaction. A client's reopen does it in `desk_post_ticket_reply` and
`desk_attach_pending_texts`. A database trigger
(`tickets_mark_notion_reset_on_reopen`) does it for any write that moves a
Ticket out of Done, which covers Kyle's reopen in the admin
(`setTicketState`). The sync only ever moves a Ticket to Done, so its own
changes never mark a reset. While it is set the sync never
finishes the Ticket (Kyle may have closed it in the admin with the task
already Done in Notion): it sets the task back to To do instead. The
reopen's follow-up, and `setTicketState` right after Kyle's reopen, do the
same reset, so a Done Kyle then sets in Notion before the next sync
finishes the Ticket. Both must claim it right before
calling Notion (`desk_claim_notion_task_reset`): the claim applies only if
the marker still holds the value they read, the task's `task_revision`
(bumped by a trigger on every change to its status or marker) is still the
one they read, the Ticket isn't Done, and no live claim exists, swaps
in a token of its own and stamps `reset_claimed_at`. Only the token's
holder calls Notion. A reopen while a claim is live
(`desk_mark_notion_task_reset`) keeps the holder's token and claim and sets
`reset_requested_again` instead of swapping the token: a new token would
let a second request claim and reset, Kyle finish the task again, the poll
close the Ticket, and only then the first holder's stalled PATCH set the
finished task back to To do. The holder finishes with
`desk_finish_notion_task_reset`: `finished` (marker cleared), `again` (a
reopen came in during the claim: the marker stays pending under a new,
unclaimed token, and the desk resets once more, up to
`MAX_NOTION_RESET_ROUNDS`, leaving any rest to the next sync) or `stale`
(its lease ran out and someone else took over). So a stale read, the
poll's or the follow-up's, never sets a task back to To do after a fresh
Done. Accepted risk: a Done Kyle sets in Notion while a claim is live,
before its PATCH lands, is overwritten by that PATCH; the Ticket is never
finished while a reset is pending, and the next sync sees To do. If
Notion refuses the PATCH, the holder releases the claim and the marker
stays for the next sync or reopen. If it times out (the PATCH may still
land) the claim is kept until its lease runs out, so no later reset
finishes, and lets Kyle's next Done stand, before that PATCH could land; a claim older than 10 minutes (longer than any
request) belongs to a request that died and can be taken over. The sync
skips the reset's Notion update only when the task's status is exactly
"To do". The schedule is
daily because Vercel Hobby only allows daily crons; on Pro, change it to e.g.
`*/15 * * * *`. A portal, email or admin reply is one transaction
(`desk_post_ticket_reply`: the message, last activity, and the reopen
decided from the Ticket's state at write time), so a Done the sync commits
just before a client's reply is reopened, with the task set back to To do,
and a Done after it fails the fence. `ticket_notion_tasks.notion_status` records what the desk last
saw or set, so a repeated or stale Done never sends a second notice.

The Notion Client link (`organization_notion_links`, set on the admin client
page through `PUT /api/admin/clients/[organizationId]/notion`) and Ticket task
IDs (`ticket_notion_tasks`) are admin-only tables with no member RLS policy;
never move them onto client-readable rows. A Notion failure never blocks a
Ticket or its emails, and is logged without content (status and error code
only).

### Logging

Desk, Twilio and ticket-route logs carry no personal data: an operation
name, the error's class name, and an allowlisted HTTP status or error code
(`errorSummary` and `safeOperationError` in `src/lib/safeError.ts`). Never
log a raw Supabase error (its `message`/`details` can echo a phone number or
message text), a Twilio response body, a phone number or part of one, or a
message body. Ticket emails (`src/lib/crm-notifications.ts`) log only the
operation name and Resend's error name and status, never the subject (a
Ticket title can be the client's text), recipients, or the provider's
message. The Twilio gateway throws only its status and numeric error
code. With `NOTION_API_TOKEN` or `NOTION_TASKS_DATABASE_ID` unset, Notion sync
is off.
