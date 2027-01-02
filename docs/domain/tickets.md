_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for Tickets, AI triage, logged tickets, Notion sync, and logging._

## Tickets and AI triage

Every Ticket event goes through the ticket desk (`src/lib/ticketDesk/`). It
owns the Ticket state and notification rules; routes only authenticate,
validate input, and call a desk entry point (`createPortalTicket`,
`receiveClientText`, `receiveKylePhoneText`, `createLoggedTicket`,
`recordClientReply`, `recordKyleReply`, `setTicketState`, `syncNotionTasks`,
`resumeUnfinishedFollowUps`, `sendText`, `welcomeContactNumber`,
`resendWelcomeText`, `assignUnmatchedText`, `ignoreUnmatchedText`, and for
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

Vercel caps request bodies at 4.5 MB, so the new Ticket form and both reply
boxes upload attachments straight to storage
(`src/lib/browserTicketUpload.ts`). `POST /api/crm/tickets/uploads` applies
the same access rules as the submit routes and gives each signed-in user 10
uploads a minute and 60 an hour. For each file it returns a single-use signed
upload URL (no upsert) for `staging/<issued at>-<upload id>` in the
`ticket-attachments` bucket, plus an HMAC-signed claim that binds the file to
that user, organization and Ticket (or to a new Ticket) for one hour
(`src/lib/ticketUploadService.ts`). The form submits only the claims. Before
anything is saved, the route checks each claim and the file count, takes
each file by moving it to a fresh name in staging, and checks that its
stored size is within the limit. A claim therefore works once: when two
submits race on one claim, the second gets a `400` and saves nothing. The
desk then moves the
file into the usual layout through `uploadTicketAttachments`, with the
message's visibility. The upload ID becomes the `ticket_attachments` row ID,
so an upload is attached at most once. If an upload fails, nothing is
submitted and the draft stays; a retry uploads the files again. Any file type
is accepted, including HEIC and files with no type. The declared type is only
recorded, and downloads are always served as attachments. Files left in
staging for over three hours are removed after the next upload starts. The
routes still accept files sent in the form itself, for older open tabs.
Never log a signed URL or a claim.

Only the service role writes `tickets`, `ticket_messages`,
`ticket_attachments` and the files in the `ticket-attachments` bucket. The
signed-in connection, an admin's included, can only read them: it has no
write grants or write policies, so a client can't write around the desk
through the Supabase API (`supabase/tests/ticket_privacy.test.sql`).

A client can read a file in that bucket only when a public
`ticket_attachments` row names its path and that row, its Ticket and its
message (which must be public too) all belong together in the client's
organization. The path must be
`<organization_id>/<ticket_id>/<message_id or "root">/<file name>`, the
only layout the app has used, so any new upload path has to keep it.
Admins can read every file. `createSignedAttachmentUrls` signs with the
service role, so it checks the same layout against the Ticket being shown
and gives no link for any other path.

Every Ticket and Ticket message records its Channel (`portal`, `email`,
`text`, or `logged`). Only the desk picks it: should a client connection
(`anon` or `authenticated`) ever insert again, a BEFORE INSERT trigger
(`force_client_channel`) forces `portal`, so a client can't pick `logged`
and silence every message to them; service-role writes keep what they set. Tickets
also have a human-facing `number`, which only the database assigns and
which never changes: a BEFORE INSERT trigger (`assign_ticket_number`,
security definer, `tickets_number_seq`) overwrites any supplied value on
every insert, and a BEFORE UPDATE trigger (`keep_ticket_number`) rejects
any change. No role but the owner has any privilege on the sequence (not
even `service_role`), and nobody has UPDATE on `tickets.number`: table
UPDATE is replaced by column-level UPDATE on every other column, so a
column added to `tickets` later needs its own
`grant update (col) ... to service_role`. Never insert or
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
other Ticket's), and shows in the client's portal history. Kyle logs one from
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
ticket creation. Never return internal notes to a client. The editable rubric
is `src/data/knowledge/ticket-triage.md`, and only internal triage reads it.

Before submitting a Portal Ticket, a client can use the ticket assistant
(`POST /api/crm/tickets/assist`, `src/lib/ticketAssist.ts`). A client can coax
the model into repeating its prompt, so the prompt holds only the client-safe
checklist in `src/data/knowledge/ticket-assist.md`. Never give it the triage
rubric, and keep priority, scope and billing rules out of the checklist.
Each signed-in user gets 10 assistant messages a minute and 60 an hour,
checked before the model is called through the shared limiter
(`src/lib/sharedRateLimiter.ts`, keyed with an HMAC of the user ID under
`RATE_LIMIT_SECRET`). Over the limit the route answers `429` with an `error`
and `Retry-After`, and the panel keeps the unsent text for a retry. This limit
does not apply to the plain Ticket form.

### Notion sync

Per ADR-0001, each new Ticket gets one task in the KYGR Solutions HQ Tasks
database (`src/lib/notionTasks.ts`, plain `fetch`): Name is the Ticket title,
Status (a select) is To do, Client relates to the organization's Notion Client
page, and Notes holds the triage summary and the admin Ticket link. The desk
creates it in `announceNewTicket`, the shared follow-up every new Ticket runs
(Portal and Text); any new Ticket entry point must use it too. A Ticket
gets at most one task, even when Notion's answer is lost: the create is
claimed in `ticket_notion_task_creates` right before the call, and the claim
is given back only when Notion refused it. A task made whose link
(`ticket_notion_tasks`) failed to save keeps its ID on the claim and is
linked by a later run, never created again. A timeout, or a claim past the
10-minute lease with no task ID, is unknown: the desk never creates again
and texts Kyle once to check Notion. A client
message on a Done Ticket (a portal or email reply, or a text that reopens it)
sets the task back to To do. Nothing else syncs.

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
marker, and nothing later in the run overwrites that. A client's reopen of
a Done Ticket (`desk_post_ticket_reply`, `desk_attach_pending_texts`) marks
the task's reset as pending (`ticket_notion_tasks.reset_pending`, a token
for that reopen) in the same transaction. While it is set the sync never
finishes the Ticket (Kyle may have closed it in the admin with the task
already Done in Notion): it sets the task back to To do instead. The
reopen's follow-up does the same reset. Both must claim it right before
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
