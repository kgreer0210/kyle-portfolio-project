_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for Tickets, AI triage, logged tickets, Notion sync, and logging._

## Tickets and AI triage

Every Ticket event goes through the ticket desk (`src/lib/ticketDesk/`). It
owns the Ticket state and notification rules; routes only authenticate,
validate input, and call a desk entry point (`createPortalTicket`,
`receiveClientText`, `receiveKylePhoneText`, `createLoggedTicket`,
`recordClientReply`, `alertUnsavedEmailReply`, `recordKyleReply`, `retryReplyDelivery`, `setTicketState`, `syncNotionTasks`,
`resumeUnfinishedFollowUps`, `retryFailedDoneNotices`, `sendText`, `welcomeContactNumber`,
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
and `duplicate` are `ok`; an unknown sender, admin sender, non-member, missing Ticket or
`invalid_attachments` is `ok: false` (still 200, since a retry would be
refused the same way); a thrown error is 500 so Resend retries. A failed
profile or membership lookup, attachment listing or attachment download
throws before anything is saved. A posted reply whose upload failed
reports `attachments: 0` and `attachmentsFailed`, and one with files left
out reports how many in `attachmentsSkipped`. Attachment download failures
are logged with `errorSummary` only.

Inbound email accepts client replies only. Kyle replies from the admin
(ADR-0003) and gets no Ticket emails, so the path that posted an admin's
email as Kyle's reply is gone. Resend's received-email API does report SPF,
DKIM and DMARC results, but keeping a path nobody uses wasn't worth
depending on them. An email whose sender has an admin profile, or whose
address is in `CRM_ADMIN_EMAILS` or `CONTACT_EMAIL`, is refused as
`admin_sender` before membership is checked. It never posts as a client
reply, even when that profile is also a member of the organization.

An email reply may carry only files; its body is then
`[1 attachment received]` (or `[N attachments received]`). Inline files
count, because iPhones send photos inline, and regular attachments go
first. Empty parts, S/MIME signatures, inline images under 10 KB
(signature logos and icons) and embedded images shown only in the quoted
history are left out quietly; the HTML is fetched with
`html_format: "cid"` to match them by `content_id`. The usual limits apply
(5 files, 10 MB each): extra or oversized files are left out, and a reply
left with neither text nor files is `invalid_attachments`. HEIC and HEIF
photos are accepted on purpose, since Ticket attachments take any type and
open as downloads. JPEG, PNG, GIF, WebP, HEIC/HEIF and PDF types come from
the file's first bytes, and a file that claims one without matching is
stored as `application/octet-stream` (`src/lib/inboundEmailContent.ts`).

Kyle gets a Relay alert (`alertUnsavedEmailReply`) when an email to a real
Ticket's signed reply address is refused (`unknown_sender`,
`admin_sender`, `sender_not_member`, `empty_body`, `invalid_attachments`)
or saved without some of its files. The alert gives the reason and the
sender, quotes the text only for a member, and points to Resend's
Receiving tab, where the email is kept. The sender is never emailed. There
is no alert for an invalid address, a missing Ticket, automated mail
(auto-replies, bounces, bulk and list mail, judged by headers, sender and
subject) or mail whose DMARC result from Resend is `fail`. Automated mail
from a member that has text is still posted as before; without text it is
ignored. `inbound_email_alerts` (service role only) holds one claim per
Resend email ID, so retries and replays alert once. If the alert for a
refusal fails, the claim is released and the webhook answers 500 so Resend
retries; after a saved reply, a failed alert is only logged. Apply
`20270102194020_inbound_email_alerts.sql` before deploying this code.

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

### Reply delivery and Done notice retries

The desk records what became of each public reply Kyle posts and of each
Done notice in `ticket_deliveries`. Admins can read that table, only the
service role writes it, and clients never see it. It holds the outcome and
which email audiences got the message, never an address or content.
`deliverToClient` in `desk.ts` is the one delivery path for first tries and
retries, so every guard is checked each time. Replies go through
`deliverKyleReply`, and anything delivery needs must come from the saved
reply so a retry has it too. A reply goes by text on a Text Ticket and on a
Portal or Email Ticket a client has texted into, with email as the fallback
(see `docs/domain/texting.md`). Other replies go by email.

A reply email to a `direct` contact (no portal access) carries the whole
reply, since they have nowhere else to read it; portal members get the
first 500 characters and the portal link. The HTML version escapes the
text and keeps its line breaks. Neither emails nor texts carry a reply's
files. The email names the public files the reply's author stored with it
(`listReplyAttachmentNames`) and never links to them: portal members are
pointed to the portal, and direct contacts are asked to contact Kyle for
them. The names are read from the saved reply on every try, so a retry
names the same files and a failed upload mentions only what was stored.
If they can't be read, Kyle's reply is recorded as a failed email and can
be tried again; the copy of a client's own reply, which has no retry, goes
out without them. A texted reply is only Kyle's words.

When Kyle attaches files to a public reply in the admin Ticket chat, the
reply box warns him if the recipient can't open them from that message:
always for a texted reply, and for an emailed one when any recipient is a
direct contact. `loadTicketChat` works this out on the server from the
same destination the send button names and from `listClientContactEmails`,
and passes only the warning to the page. If that lookup fails, the page
still loads, with a general warning for a texted reply and none for an
emailed one.

A failed recipient lookup throws in `listClientContactEmails` and is
recorded as a failure, as is a refused email to either audience. The reply
stays saved and the route still answers `201`. A client with nobody to
reach is recorded as `no_recipients`. Logged tickets, internal notes and
copies of a client's own reply get no record, and messages from before this
table have none. Saving an outcome is tried twice and is idempotent: a
repeat for the same reply, or for the same Done of a Ticket, changes
nothing, so a lost response never cancels or duplicates a Done notice. If
the outcome still can't be saved after two tries, that is only logged.

The admin Ticket chat shows a failed reply as Not delivered with Try again.
When the provider may have taken it (`providerOutcomeUncertain`), it shows
Status unknown with Try again.
`POST /api/admin/tickets/[ticketId]/retry-delivery` calls `retryReplyDelivery`,
which claims the retry atomically (`desk_claim_ticket_delivery`), so a
double-click sends once. The retry skips audiences already emailed. A retry
whose request died can be tried again after 10 minutes.

The daily cron (`/api/cron/notion-sync`) retries Done notices that
definitely failed, after the Notion sync and inside the sweep's deadline
(`retryFailedDoneNotices`). Each notice gets at most three retries within 7
days, at least an hour after its last try, and a run takes at most 20. A
notice is retried only while the Ticket is still in that same Done, and is
cancelled otherwise. The claim makes sure two runs never send it twice. A
notice whose text or email may have gone out is never retried
automatically, a retry whose text may have gone out stops without emailing,
and a retry whose request died is never taken over. Recording a Done
notice cancels failed notices for earlier Dones of that Ticket, and one
recorded after a newer Done's notice is cancelled itself. Apply
`20270102194030_ticket_deliveries.sql` and
`20270102194080_done_notice_record_once.sql` before deploying this code.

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

A client's text to the Business number never joins a Logged ticket on
arrival. Kyle can still add Pending texts to one with Add to Ticket, and
texts that joined one before this rule stay there. When a Logged ticket
holds client texts, the notice above its reply box links to the client's
Inbox conversation, where Kyle can answer them.

A Ticket is Open, Waiting on client, or Done (`src/lib/ticketStatus.ts`;
see GLOSSARY.md). Admin may set any of the three. A public client reply on a
Waiting-on-client or Done Ticket reopens it to Open (`statusAfterReply` in
`src/lib/ticketDesk/rules.ts`). The only status message a client gets is one Done
notice when a Ticket moves to Done (a text for Text Tickets, otherwise an
email, even when the client texted into a Portal or Email Ticket). A Done notice that definitely failed is retried by the daily cron
(see "Reply delivery and Done notice retries"). Nothing nudges or
auto-resolves Tickets. The portal's open view is Open plus Waiting on client.

New client tickets are triaged after creation (the desk's `followUp`, run with
Next's `after()`). AI may add an internal-only analysis note, raise priority,
infer category, and add flags to Kyle's first Relay alert. A triage failure must not block
ticket creation. Never return internal notes to a client. The editable rubric
is `src/data/knowledge/ticket-triage.md`.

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
