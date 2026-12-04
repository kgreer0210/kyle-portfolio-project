# AGENTS.md

## Purpose

This is the canonical development guide for the KYGR Solutions portfolio and
client portal. Keep it aligned with the code and keep tool-specific notes in
their tool-specific files.

## Current system

The repository is a Next.js 16 App Router application with two connected
surfaces:

- A public marketing site with portfolio, services, contact, and an AI
  visitor assistant.
- An authenticated Supabase CRM with separate client and admin experiences,
  support tickets, organization notes, billing metadata, and passkey
  management. Project work is tracked in Notion, not here (ADR-0002).

The application is deployed at `kygrsolutions.com`. npm is the declared package
manager.

## Commands

```bash
npm install
npm run dev
npm run lint
npm run build
```

Run tests, lint, and a production build for changes that affect runtime behavior
or dependencies. Add focused tests when introducing logic that warrants
automated coverage.

## Code map

- `src/app/` — pages, layouts, metadata, and API route handlers
- `src/components/` — public UI and `crm/` components
- `src/data/` — portfolio data and live AI knowledge Markdown
- `src/lib/` — auth, Supabase clients, CRM logic, AI, and external
  integrations
- `src/types/` — shared domain types
- `supabase/migrations/` — ordered database schema changes
- `public/` — site images and project screenshots

Protected routing is enforced in `middleware.ts`: unauthenticated users are
sent to `/login`, admins stay in `/admin`, and clients stay in `/portal`. Route
handlers and server helpers must still enforce authorization; middleware is not
a substitute for resource-level checks.

## Domain behavior to preserve

### Visitor assistant

`src/lib/chatKnowledge.ts` reads the Markdown files under
`src/data/knowledge/` on every request. Those files are runtime inputs, not
documentation clutter. The assistant answers first, asks at most one follow-up,
does not quote prices, and offers scheduling naturally. Chat turns are stored
in Supabase and finalized with lead scoring and an email digest.

Project facts are not duplicated in Markdown. `src/lib/chatProjectKnowledge.ts`
derives them at request time from `src/data/projects.ts` (`getPublishedProjects()`,
completed projects only, no screenshot captions or challenge text), so adding or
removing a project there updates the assistant. Keep project names out of the
knowledge Markdown.

Abuse protection and contact capture (see README "Chat abuse protection"):

- `src/lib/chatGuard.ts` runs before anything is stored or the model is called:
  per-IP and per-conversation rate limits (`src/lib/rateLimit.ts`, Supabase RPC
  `chat_rate_limit_hit`, HMAC-keyed with `RATE_LIMIT_SECRET`, in-memory
  fallback), then Cloudflare Turnstile on the first message
  (`src/lib/turnstile.ts`, action `chat`, exact hostname allowlist). The pass is
  stored in `chat_conversations.turnstile_state`; never trust a client flag.
  Missing site key, secret, or hostnames bypasses Turnstile with a diagnostic
  log and keeps rate limits. With keys present it fails closed: no token, a
  blocked script, or a Cloudflare outage gives a retry state in the widget with
  the phone line and contact form still visible, never an unverified message.
- `src/lib/chatContact.ts` parses email and US phone, merges without overwriting
  captured values, and decides when the assistant may ask for contact (once).
  The generated system prompt carries only on-file flags, never a stored value,
  and logs and client responses never include contact details. The visitor's own
  messages still go to the model provider unredacted, as before; do not claim
  more than that.
- Storage helpers in `src/lib/chatStorage.ts` throw `ChatStorageError`
  (content-free; logged by operation and code only). The chat route turns any
  state-read, conversation-write, or user-message failure into 503
  `storage_unavailable` JSON before the model runs, and never continues on an
  unknown contact state.
- Rejections are non-streaming JSON with a `code` (`turnstile_required`,
  `turnstile_failed`, `turnstile_unavailable`, `storage_unavailable`, `rate_limited`, `invalid_request`) that the widget uses to
  restore the message for a retry.

`diagnostic-questions.md` keeps its historical filename but now contains the
visitor-intent response guide. Do not rename it without updating the loader.

### Legal pages and SMS consent (A2P 10DLC)

`/privacy`, `/terms` (SMS program terms at `#sms-terms`), and `/sms` are what
carriers review for the Customer Care campaign. They render fully on the
server through `LegalPage` with no reveal motion, and the footer shows
"© 2026 KYGR Solutions LLC" with links to all three. The legal entity is
exactly `LEGAL_ENTITY_NAME` ("KYGR Solutions LLC"). The texting line is
`SMS_BUSINESS_NUMBER` / `SMS_BUSINESS_NUMBER_E164` in `src/data/contact.ts`
(the Business number, (478) 777-5799). `PHONE_*` is Kyle's call line; don't
use it for texting.

- The `/sms` consent box starts unchecked and is never required. Its wording
  lives in `src/data/smsConsent.ts`; change it only with a new
  `SMS_CONSENT_VERSION`. It and the `/terms` SMS section must describe the
  same program: customer care texts from Kyle at KYGR Solutions LLC about
  support requests and project updates. Both the fetch and the no-JavaScript
  post submit the version shown (a hidden field). `/api/sms-consent` stores
  the server-owned text for that version (`resolveSmsConsentText`); an
  unknown or stale version gets a "please reload" answer and stores nothing.
  The stored page URL is server-owned too (`smsPageUrlFor`: the production
  `/sms` page, or a preview's own origin + `/sms`), never a submitted value
  or the Referer. It stores a row, then emails Kyle a notice with only the
  submitter's name and the `sms_consents` row id (the full record is in
  Supabase). Never add the mobile number, the box state, the STOP status,
  the consent version, or the consent wording to that email or anything
  else sent to Resend: `/privacy` promises SMS opt-in data and consent go to
  no third party except the texting provider (Twilio), per carrier error
  30932 guidance. It never sends a text or calls Twilio.
- Without JavaScript the route answers with a 303 to a plain `/sms` (never a
  query string) and a one-time cookie, `sms_form_notice` (`Path=/sms`,
  `Max-Age=60`, `HttpOnly`, `SameSite=Lax`, `Secure` on HTTPS), that holds
  only a generic notice from `SMS_FORM_NOTICES` (`submitted` or an error
  kind), never the box state, name, or number. `middleware.ts` reads it on
  `/sms`, passes it to the page as the `x-sms-form-notice` request header
  (a client-sent one is dropped), and clears it, so the page shows the
  notice once (`src/lib/smsFormNotice.ts`). Checked and unchecked posts get
  the same redirect and the same `SMS_SUBMITTED_MESSAGE`. Don't put the
  outcome back in the URL: Sentry traces every page load.
- The fetch path shows a confirmation only for a JSON body whose `status`
  is `checked` or `unchecked`; any other response gets the generic error.
- The visitor isn't verified, so the `/sms` response never depends on the
  number's history. Every checked submission gets the same
  `SMS_CHECKED_MESSAGE` ("If you ever texted STOP ..., text START ...").
  The route doesn't look up STOP status; before texting a number, check
  `sms_is_opted_out` (a checked form never clears a STOP).
- `/api/sms-consent` order: same-site check (`isAllowedFormOrigin`: Origin,
  then Sec-Fetch-Site, then Referer, against the request host and
  kygrsolutions.com), JSON or urlencoded only, the shared rate limiter
  (`getSharedRateLimiter`, same RPC, HMAC, and /64 IPv6 buckets as chat),
  then an 8 KB capped body read. Log only error names and codes, never the
  name, number, or a raw error body. The shared limiter's fallback log uses
  `safeErrorCode` (`RateLimitStoreError` carries only the provider's code).
- `public.sms_consents` is the one consent and opt-out record (Kyle's
  decision, Dec 2 2026). RLS is on with no policies; `service_role` gets
  only `select` and `insert` (granted explicitly, never update, delete, or
  truncate), and `anon`/`authenticated` get nothing. Rows are append-only,
  one per event, with `method`:
  - `web_form`: an `/sms` submission, checked or not. This is the opt-in
    proof: name, `phone_e164`, `consent`, the exact `consent_text` and
    `consent_version`, `occurred_at` (submitted), IP, user agent, page URL
    (required and non-blank for web form rows; keyword rows may leave it
    null).
  - `sms_keyword`: a keyword texted to the Business number. Insert
    `consent = false` for STOP-type keywords and `consent = true` for
    START-type keywords, with `keyword` (upper-cased) and `occurred_at`
    (received). Never update or delete rows to change state. A check
    constraint enforces the families: STOP, STOPALL, UNSUBSCRIBE, CANCEL,
    END, QUIT, REVOKE, OPTOUT with `consent = false`; START, YES, UNSTOP
    with `consent = true`. HELP and anything else is rejected. These match
    the ticket desk's `CARRIER_KEYWORDS`; change both together.
- "Opted out now" is `select public.sms_is_opted_out('+1...')` (service role
  RPC). Only `sms_keyword` rows decide it: the number is opted out when its
  latest keyword row is a STOP. Once a number texts STOP, only a later START
  clears it; a checked web form never does (it opts a number in only when
  there is no outstanding STOP), and an unchecked form never changes
  anything. Ties on `occurred_at` go to STOP, then the later `created_at`,
  then `id`. With no keyword rows the number is not opted out. The ticket
  desk writes the `sms_keyword` rows (insert only, never HELP) and reads
  this function (see "Texting opt-out and the welcome text").
- Deploy order: apply `supabase/migrations/20261202160000_sms_consents.sql`
  to the target database **before** deploying the `/sms` form. Without the
  table every `/sms` submission returns the generic error and stores
  nothing. Kyle applies it; agents never apply migrations to production.
- Sentry must never see a phone number, a cookie, a shared text, a request
  body, a query string, a header or an IP, in any event type on any route.
  One central scrubber, `src/lib/sentryScrub.ts`, is spread into
  `sentry.server.config.ts`, `sentry.edge.config.ts` and
  `src/instrumentation-client.ts` (`sentryPrivacyOptions` plus
  `sentryPrivacyIntegration()`); never patch a single route instead. It is
  default-deny: `dataCollection` turns off all request, user and query
  collection (the browser also sends `infer_ip: never`), the server's
  httpIntegration never reads a request body (`ignoreAllRequestBodies`),
  and `beforeSend`, `beforeSendSpan`, `beforeBreadcrumb` and a dynamic
  sampling context hook drop request data, user data and query strings
  (including `contexts.nextjs.request_path`), and redact E.164/US phone
  numbers and `kygr_share_*` values anywhere else in the event. A DSC
  continued from an incoming `baggage` header skips `createDsc`, so the
  integration also scrubs every envelope header's `trace` (`beforeEnvelope`,
  standard DSC keys only), and the server and edge configs set
  `tracePropagationTargets: []` so no `baggage` goes to Twilio, Notion or
  Resend. The browser posts to our own `/monitoring` route
  (`src/app/monitoring/route.ts`, `src/lib/sentryTunnel.ts`), which accepts
  only our DSN and forwards the envelope alone: never the visitor's IP,
  User-Agent, Origin, Referer, baggage or cookies (only `Content-Type`
  goes upstream). Before forwarding, `prepareTunnelEnvelope` scrubs every
  item again on the server, since a browser's own scrubbing can't be
  trusted: the header's DSC, events, transactions, spans, sessions (their
  IP and user agent attributes removed) and client reports. Any other item
  type, such as an attachment, is dropped. The envelope and item headers
  are rebuilt from known fields only (envelope: `event_id`, `sent_at`, our
  `dsn`, `sdk.name`/`sdk.version`, the scrubbed `trace`; item: `type`, the
  recomputed `length`, `content_type`, `item_count`): never pass the
  browser's other header fields through. Don't switch back to the SDK's
  `tunnelRoute`, which forwards those headers. Span attributes under
  `network.local.`, `network.peer.`, `net.peer.`, `net.host.` and `net.sock.`
  (addresses) are dropped by the central scrubber.
  `traceLifecycle` is pinned to `stream` (SDK 11.21's default): every span,
  the transaction's root included, goes through `beforeSendSpan`, and
  `beforeSendTransaction` is ignored, so don't rely on it. Keep these
  options if you change the Sentry configs; `src/lib/__tests__/sentryScrub.test.ts`
  runs SDK-shaped error, transaction and span events through them. The
  `/api/sms-consent` route
  catches everything it throws and logs only the error name, so nothing
  reaches `onRequestError` with submitted data in its message.
- Database tests: `supabase/tests/run-sms-consents-tests.sh` (Docker; use
  `sg docker -c '...'` if needed) starts a throwaway Postgres 16 with stub
  Supabase roles, applies the migration, and runs
  `supabase/tests/sms_consents.test.sql`. Run it after changing the
  migration. Never point it at a real project.

### Legacy onboarding

There is no client questionnaire, and the Projects feature that replaced it is
retired too (ADR-0002); its tables were dropped by
`20261202120100_retire_projects.sql`. Don't reintroduce project, milestone,
task, request, update, or SOW storage; project work lives in Notion.

- `client_onboardings` and `onboarding_step_responses` are read-only history
  shown at `/admin/clients/[id]/onboarding`; keep `onboardingSteps` and
  `formatFieldValue` in `src/lib/crm.ts` for that page.

### Client setup

Creating a client (`/api/admin/clients`) never sends a portal invite. "Send portal invite" on the client record
(`/api/admin/clients/[organizationId]/invite`) is the only invite path, and it
is optional.

Each client contact can have mobile numbers in `contact_phone_numbers`:
stored in E.164, unique across all clients so a text matches one contact.
Admins manage them; organization members can only read their own
organization's numbers (RLS). The signed-in role has an explicit `select`
grant on `contact_phone_numbers` and `organization_notion_links` (RLS picks
the rows); writes go through the service role. Pages that read them throw on
a failed query instead of showing an empty list Kyle might save over. Normalization and duplicate detection are pure
in `src/lib/contactPhones.ts` (numbers without `+` are read as US/NANP);
`src/lib/contactPhoneStore.ts` checks stored numbers and replaces an
organization's list through the `replace_contact_phones` database function
(service role only): one transaction, serialized per client, so a failed
save changes nothing. Each number has a texting switch (`texting_enabled`,
on by default). The admin form saves the whole list through
`PUT /api/admin/clients/[organizationId]/phones`; validation errors come back
per field (`fieldErrors`) so the form marks the right input.

Admin routes validate params and bodies with zod before any query
(`src/lib/adminRouteInput.ts`: row IDs are UUIDs).

### Tickets and AI triage

Every Ticket event goes through the ticket desk (`src/lib/ticketDesk/`). It
owns the Ticket state and notification rules; routes only authenticate,
validate input, and call a desk entry point (`createPortalTicket`,
`receiveClientText`, `receiveRelayReply`, `createLoggedTicket`,
`recordClientReply`, `recordKyleReply`, `setTicketState`, `syncNotionTasks`,
`sendText`, `welcomeContactNumber`, `resendWelcomeText`, `assignUnmatchedText`,
`ignoreUnmatchedText`, `approveHeldText`, `ignoreHeldText`). Do not add state or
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

### Client texts (Business number)

Twilio posts inbound texts to `POST /api/twilio/sms`
(`src/app/api/twilio/sms/route.ts`, logic in `src/lib/twilioInbound.ts`). The
handler verifies `X-Twilio-Signature` (`verifyTwilioSignature`) against
`${NEXT_PUBLIC_SITE_URL}/api/twilio/sms` before anything else, so the Twilio
webhook must be configured with exactly that URL, plus a connection
override fragment that retries 5xx responses and read timeouts:
`https://<site>/api/twilio/sms#rc=3&rp=ct,rt,5xx`. Twilio's docs
(webhooks connection overrides) say it leaves the fragment out of the
signature computation, so `verifyTwilioSignature` validates unchanged;
confirm with one test text after setting it. Without it Twilio retries only
a failed connection (its default, `rc=1&rp=ct`), never a 500 or a timeout,
and a text whose request failed is lost (only a log line remains). Every
retry is safe: each desk write is keyed by the MessageSid. Every "Twilio
retries" below assumes this override. It then calls the desk's
`receiveClientText`, or `receiveRelayReply` for texts from
`KYLE_PERSONAL_PHONE` (which never become client Tickets):

- The sender is matched to a client by `contact_phone_numbers`. A text from
  a number not saved to any client becomes an Unmatched text, never a Ticket
  (see "Unmatched texts" below). Carrier keywords (STOP,
  START, HELP, ...) never create or join Tickets; see "Texting opt-out" below.
- Each Twilio `MessageSid` is claimed in `inbound_texts` (service-role only,
  never client-readable), so a retried webhook does nothing. A text that
  joins a Ticket is written in one transaction
  (`desk_append_client_text`: the claim, the client message, its
  `inbound_texts.message_id` link, and the Ticket's last activity and
  reopen), so a failure leaves nothing and a replay never posts twice. Steps
  after that commit (the Notion reopen, Kyle's alert) are logged on failure,
  never thrown. A held text is written the same way
  (`desk_hold_client_text`, below), and so are a carrier keyword
  (`desk_record_text_keyword`: the claim and its
  `sms_consents` row) and an Unmatched text (`desk_record_unmatched_text`).
  An interrupted request leaves nothing behind, so the replay does the work;
  never claim a text in one write and act on it in another.
- The desk looks the sender up before it writes, and an admin can remove
  the number or move it to another client in between. So
  `desk_append_client_text` and `desk_hold_client_text` take the per-number
  advisory lock the assignment uses, lock the number's
  `contact_phone_numbers` row (`for update`, which `replace_contact_phones`
  waits on) and check it is still saved to the expected client (and that
  the Ticket is that client's). If not they write nothing and return
  `rerouted`, and the desk routes the text again from a fresh lookup (the
  new client, or Unmatched); after three changes in a row it throws so
  Twilio retries.
- The 3-day join rule: a text joins the organization's most recently active
  Ticket if it changed in the last 3 days (a Waiting-on-client or Done Ticket
  reopens to Open). Otherwise it becomes a Held text (GLOSSARY.md,
  ADR-0003), never a Ticket: it joins the client's waiting held
  conversation (state `held`), from any of its saved numbers, or starts
  one. Nothing is sent to the client and no triage or Notion task runs;
  Kyle gets a held-text Relay alert for every held text
  (`formatHeldAlert`: `[held H7 Acme] got it, thanks` and the hint line
  `#ok to make a ticket, IGNORE to dismiss, or reply to answer`). Held
  texts never expire. One transaction writes it
  (`desk_hold_client_text`: the claim, the held text with its
  `inbound_text_id`, and the conversation). The desk decides from a read
  made before the write, so the function re-makes the decision under a
  per-client intake lock (`'text_intake:' || organization_id`, taken after
  the number's lock) with `p_join_since` (now minus `TEXT_JOIN_WINDOW_MS`):
  a Ticket active since then means `join` (nothing written; the desk joins
  the text to it), then a waiting held conversation is joined, else a new
  one starts. It returns what it wrote, and `rerouted` and `duplicate` as
  above. The client gets `TEXT_ACKNOWLEDGEMENT` (or Kyle's words) only when
  Kyle approves the conversation, and only then do triage, the numbered
  alert and the Notion task run (see "Relay alerts and Relay replies").
  `desk_open_text_ticket` (the old open-at-intake write) is no longer
  called by the desk; don't reintroduce it.
- Held texts are admin-only: `held_conversations` (the client, its `H`
  number, state `held`/`approved`/`answered`/`ignored` with the time each
  was reached, the Ticket an approval opened, who settled it; at most one
  `held` per client) and `held_texts` (sender, body with the media marker,
  time received). Admins read them, only the service role writes, and no
  portal or client code may touch them
  (`src/app/__tests__/heldTextsAdminOnly.test.ts`). The `H` number works
  like `tickets.number`: a trigger and `held_conversations_number_seq`
  assign it on insert, a trigger rejects any change, and nobody has UPDATE
  on the column (a column added later needs its own
  `grant update (col) ... to service_role`). A held-text alert is sent after
  intake commits, so a crash in between can lose the alert, like joins and
  Unmatched texts; the admin held-text tab is the backstop.
- Kyle's public replies on a Text Ticket (Relay reply, admin screen or email)
  go to the number that last texted about it, as an SMS from the Business
  number, instead of a client email. The number must still be saved to the
  Ticket's client with texting on; a former contact, a number now saved to
  another client, an opted-out number, or any send failure gets the client
  email instead. The Done notice does the same (`doneText`). A failed
  lookup of the number or its owner counts as not sent: the client is
  emailed, never skipped.
- Client emails (replies, Done notices, and these fallbacks) go to the
  organization's portal members plus its primary contact email from Client
  setup, deduplicated ignoring case (`listClientEmails`), so a client
  created without a portal invite still gets them. Inbound email accepts
  replies only from active portal members, so the desk sends one email per
  audience (`DeskEmail.audience`): `portal` members get the reply
  invitation and the signed reply address; `direct` contacts (a primary
  contact who isn't a member, or a disabled member) get no reply address,
  no portal link and no "reply to this email", only "text me at
  (478) 777-5799 or email me at kylegreer@kygrsolutions.com"
  (`src/lib/crm-notifications.ts`).

### Relay alerts and Relay replies (ADR-0002)

Kyle gets no Ticket emails. Every new Ticket, every new client message on
any Channel except Logged, every Held text and every Unmatched text is texted
to `KYLE_PERSONAL_PHONE` as a Relay alert.
The gate is the incoming message's Channel: a client's text to the Business
number that joins a Logged ticket still alerts Kyle, or nobody would see it.
An alert suppressed because Kyle's phone opted out is not logged, so no
Relay reply can follow it. An example alert:
`[#12 Acme] can you swap the hero image?`. A new Ticket's alert is sent
after triage and carries its triage flags (`⚠ likely out of scope`,
`⚠ urgent`, `⚠ major work`, `⚠ missing info`); later alerts don't. Format and
flags live in `src/lib/ticketDesk/rules.ts`. Each alert is logged in
`relay_alerts` (Ticket, message, text, time sent, Twilio SID; admins read,
service role writes). The row is written as `pending` right before the send
(`startRelayAlert`; if that write fails nothing is sent) and finished with
Twilio's answer after it (`finishRelayAlert`). Only an alert Twilio accepted
(a non-null SID) or one still pending can be answered: one the gateway
didn't send (`SMS_GATEWAY_MODE` not `live`) or Twilio refused is logged for
the record, but reply routing and the 7-day guard skip it. An alert that
stays pending (a timeout, or a failed save after Twilio took it) may be on
Kyle's phone, so a plain, `#new`, bare `#ok` or IGNORE reply while any alert
from the last 7 days is still pending, his latest or an earlier one, is
rejected (`unconfirmed_alert`, `hasPendingRelayAlert`: he is asked to start
with the ticket number) instead of being routed by his latest alert. Pending
rows are never expired or cleared automatically: after an uncertain send,
Kyle needs `#12 …` (or `#ok H7` / `#H7 …` for a held text) for every reply
until that row is finished or is older than 7 days. Replies that name their
Ticket or held conversation are unaffected.
Without `KYLE_PERSONAL_PHONE`, no alerts are sent.

Kyle's text back to the Business number is a Relay reply:

- A plain reply goes to the Ticket in his most recent alert; `#12 …` goes to
  Ticket 12; `#new …` splits the client's latest Business-number text that
  joined the alerted Ticket (any Channel; never a Ticket's opener: the text
  that opened a Text Ticket, or one already split off) into a new Text
  Ticket. The text's message moves to the new Ticket with its
  `inbound_texts` link (found by `inbound_texts.message_id`), which is
  marked as the new Ticket's opener (`opens_ticket`) so no later `#new`
  moves it again; only texts that join afterwards can be split. Both
  Tickets get an internal note, and it replies there if text follows. The
  split, Kyle's reply on the new Ticket and the reply's log row commit
  together (`desk_split_text`), so it happens once. The function returns
  the new Ticket row (never read it back after the commit) and records a
  `ticket_follow_ups` row. The new Ticket is triaged after the response,
  then Kyle's alert with its number and triage flags goes out, then its
  Notion task.
- Follow-ups (`ticket_follow_ups`, kind `split`, `assignment` or
  `approval`): the steps after a `#new`, an Unmatched assignment or a
  held-text approval commits (delivering Kyle's reply or the
  acknowledgement, triage, Kyle's alert about the new Ticket, the Notion
  task, the welcome text) are claimed with `desk_claim_ticket_follow_up`
  (a 10-minute lease). Each
  send (Kyle's reply to the client, Kyle's confirming alert) has two marks:
  `*_attempted_at` is set right before the send, and only after it
  succeeds is it marked delivered (`reply_delivered_at`,
  `kyle_alerted_at`). A send that failed clears its attempt, so a retry
  sends it again. An attempt with no outcome (the request died mid-send) is
  uncertain and is never sent again: it is settled as sent, and for
  Kyle's reply he gets a text saying it may not have reached the client
  (an interrupted acknowledgement is settled silently: he wrote no reply). A
  request that finds another one already started a send doesn't settle it
  or close the follow-up: it stays open, and a resume after the lease finds
  the attempt and treats it as uncertain. A provider error whose outcome is
  unknown (`providerOutcomeUncertain` in `rules.ts`: a timeout, a lost
  connection, or a 408/500/502/504) counts as possibly done, never as
  failed: the split alert is settled, not resent. Only a refusal (any other
  status Twilio or Notion sent back) is retried. On a
  resume, Kyle's reply is read back first (a failed read leaves it owed; a
  deleted message or missing admin profile texts Kyle a notice). Triage's
  summary and flags are saved on the follow-up (`ticket_follow_ups.triage`)
  before the Ticket is marked triaged, so a resume after triage still has
  them for Kyle's alert. The steps run one after the other (triage, then
  Kyle's alert, then the Notion task, then the welcome text), never in
  parallel. An assignment or an admin approval owes no alert: Kyle acted
  himself. The follow-up is marked done only when every send is settled,
  triage ran (a failed run or save leaves the Ticket untriaged and is run
  again; triage that is off counts as done) and the Notion task and welcome
  text didn't fail; otherwise it stays open. A retry that finds the
  committed `#new`, assignment or `#ok` resumes the unfinished steps, and
  the daily cron
  (`/api/cron/notion-sync`, `resumeUnfinishedFollowUps`) resumes any left
  unfinished in the last 7 days. The cron runs `syncNotionTasks` first, then
  the held-answer backstop (`settleStaleHeldAnswers`, see Answering), and
  gives the sweep a deadline inside `maxDuration`, so a slow sweep never
  delays closing Tickets done in Notion. Any route that can run triage must
  be in `outputFileTracingIncludes` in `next.config.ts` (it reads
  `ticket-triage.md`).
- It is accepted only if it answers an alert from the last 7 days (for `#12`,
  an alert about Ticket 12). This guards against caller-ID spoofing. Never
  log or treat any other text as an alert.
- The reply is posted as Kyle's public message (his admin profile, Channel
  `text`) and delivered on the Ticket's Channel: SMS for Text Tickets, email
  to the client contacts for Portal and Email Tickets. If the SMS isn't sent
  (opted out, texting off, gateway disabled, Twilio error) it is emailed
  instead.
- Every reply is logged in `relay_replies` by Twilio `MessageSid` (so a
  retried webhook posts once) with its outcome: relayed, split, ignored,
  approved, answered, or rejected plus the reason. The row is the claim and
  is only ever written
  with its outcome, never as a bare claim: with Kyle's message
  (`desk_post_relay_reply`), with the split (`desk_split_text`), with the
  approval (`desk_approve_held_conversation`), with the answer
  (`desk_answer_held_conversation`), with the dismissal for IGNORE
  (`desk_ignore_unmatched_text_by_relay`, `desk_ignore_held_conversation`), or as one
  insert for a rejected reply (`desk_record_relay_reply`). Routing before that only reads.
  Every one of those writes (and `desk_authorize_held_answer`) takes a
  transaction advisory lock on the reply's MessageSid
  (`relay_reply:<MessageSid>`, before any other lock) and refuses, as a
  duplicate, a reply another path already claimed: its `relay_replies`
  row, or any answer send for it, whatever its outcome
  (`desk_fence_relay_reply`). Once that send was `revoked` or `not_sent`,
  the reply may still be posted on the Ticket its own conversation was
  approved into (`desk_post_relay_reply`) or rejected about its own
  conversation (`desk_record_relay_reply`), and nowhere else. So overlapping deliveries of one reply
  routed to different places can't text two clients, log a false
  rejection, or lose the answer's record. So an
  interrupted request leaves nothing and the retry does the work; a retry
  after the commit finds the row. Delivery failures after the commit are
  logged, not retried. A rejected reply also texts Kyle a short notice (not
  an alert, so it can't be answered).
- A carrier keyword (STOP, START, HELP, ...) from Kyle's phone is handled as
  a keyword (consent row; Twilio sends the reply), never relayed to a
  client.
- If the latest alert is an "[unknown]" alert, IGNORE dismisses that
  Unmatched text (outcome `ignored`). The dismissal and the log row are
  one transaction that checks the MessageSid first, so a retried IGNORE
  that is now routed to a newer "[unknown]" alert dismisses nothing. Any
  other reply is rejected
  (`unmatched_text`) so nothing reaches an unknown number, unless Kyle has
  already assigned it, in which case the reply goes to its Ticket.
- Held-text alerts (`[held H7 Acme] …`, `formatHeldAlert`) are logged in
  `relay_alerts` with `held_conversation_id` (an alert is about exactly one
  of a Ticket, an Unmatched text or a held conversation). `parseRelayReply`
  recognises, case-insensitively, `#ok` and `#ok H7 …` (kind `approve`;
  `heldNumber` is null for a bare `#ok`) and `#H7 …` (kind `held`; `ignore`
  for `#H7 IGNORE`). The pending-alert rule: a bare `#ok`, a plain reply and
  IGNORE route by Kyle's latest alert, so they are rejected
  (`unconfirmed_alert`) while any alert from the last 7 days is pending.
  `#ok H7` and `#H7 …` name the conversation, so they skip that check, but
  need a held-text alert about H7 from the last 7 days (`no_recent_alert`;
  `unknown_held` for no such H number). `#ok` whose latest alert isn't a
  held-text alert (a Ticket or "[unknown]" alert) is `not_held_alert`;
  `#new` on any held-text alert is `nothing_to_split`.
- Approving (`#ok`, ADR-0003): one transaction
  (`desk_approve_held_conversation`, the store's `approveHeldConversation`)
  takes the client's intake lock, then writes the reply's log row (outcome
  `approved`), opens a Text Ticket (Channel `text`, no author) from the
  oldest held text, adds the rest as client messages, links each
  `inbound_texts` claim (the oldest as `opens_ticket`), posts Kyle's words
  after `#ok` as his public message, marks the conversation `approved` with
  the Ticket, and records an `approval` follow-up. `#ok H7` always opens its
  own Ticket, never joining another active one. The client then gets
  Kyle's words through the guarded client-text path with its email
  fallback, or `TEXT_ACKNOWLEDGEMENT` for a bare `#ok` (or the admin's
  Approve) by SMS only, through the same guarded client-text path
  (`textAcknowledgement`: `desk_authorize_client_text`, then
  `desk_confirm_client_text`; never emailed: no Ticket message holds it),
  each at most once (`deliverFollowUpReply`). The acknowledgement is
  settled by its outcome: sent, not sendable (opted out, texting off, a
  moved number) or of unknown outcome (never resent) settle it; a Twilio
  refusal or a failed check leaves it owed, so a resume sends it. Triage
  reads every held text of the conversation (the Ticket's description
  holds only the oldest; the rest are its client messages), without
  changing the Ticket, within the 5,000 characters triage reads
  (`heldTextsTriageDescription`: each text gets a fair share, and a long
  one loses its middle, so a long first text never cuts off the later
  ones). If the held texts can't be read, triage stays owed (never run on
  the oldest alone) and the follow-up stays open. After the response the follow-up runs triage, then the
  numbered new-Ticket alert with flags (`[#12 Acme] … ⚠ urgent`), then the
  Notion task. A retried MessageSid or a second `#ok` on an approved
  conversation opens nothing (it resumes an unfinished follow-up). `#ok` on
  an answered conversation is rejected (`held_answered`): Kyle already
  answered it without a Ticket. `#ok` on an ignored one is `held_ignored`
  ("Not approved: …").
- Answering: a plain reply whose latest alert is a held-text alert, or
  `#H7 words`, texts Kyle's words to the client from the Business number
  (`answerHeldConversation`). No Ticket is made and the conversation becomes
  `answered` (unless the client texted again after the answer was
  authorized: then it stays `held`, so Kyle can still `#ok` it); no words is
  `empty`. The send is guarded like a Ticket text:
  `desk_authorize_held_answer` (the number that last texted in the
  conversation is still the client's, texting on, not opted out; recorded
  in `outbound_client_texts` as kind `answer` with the conversation, keyed
  by the reply's MessageSid in `relay_provider_message_id`), then
  `desk_confirm_client_text` right before the Twilio call (it also needs
  the conversation still `held` or `answered`, read under the client's
  intake lock and the conversation's row lock, after the number's lock and
  row as in `desk_hold_client_text`: an approve or ignore that
  landed after the authorization makes it `revoked`, nothing is sent, and
  the reply follows the new state). Only then is the
  answer recorded: `desk_answer_held_conversation` takes the client's
  intake lock and writes the reply's
  `relay_replies` row (outcome `answered`), the answer in `held_answers`
  (admin read, service role writes; linked to its send) and the state
  `answered` (`answered_at` keeps the first answer) in one transaction; a
  held text inserted after the one recorded at authorization
  (`latest_held_text_id`; insertion order is `held_texts.seq`, never
  `received_at`, which is the app server's clock) leaves it `held`. If
  the conversation was approved while the answer was in flight, the
  answer is also posted as Kyle's public message on its Ticket (never
  sent again), so the Ticket's history is complete. If reading Kyle's admin
  profile fails (not merely finds none), that write raises and commits
  nothing (`p_author_lookup_failed`), so the retry records it from the
  stored send result without texting again.
  Opted out, texting off, a moved or removed number, or a Twilio refusal:
  nothing is sent, the conversation stays as it was (`held` or
  `answered`), the reply is logged
  `rejected` (`held_not_sendable`; for a Twilio refusal the send is marked
  `not_sent` in that same fenced transaction, `desk_record_relay_reply`'s
  `p_outbound_id`, and if even that fails the request throws so Twilio
  retries) and Kyle gets a notice
  (`formatHeldAnswerNotSentNotice`: the client and the reason; for a held
  conversation also `#ok H7`, for an answered one that it stays answered).
  There is no email fallback. An unknown outcome
  (`providerOutcomeUncertain`; a Twilio success whose body can't be read or
  has no SID counts too) counts as answered, is never resent, and Kyle
  is told it may not have arrived (`formatHeldAnswerUncertainNotice`). A
  retry after the log row is a duplicate. A retry with no log row whose
  MessageSid already has an answer send (`findHeldAnswerSend`) resumes it on
  the send's own conversation without routing, so a newer alert never
  redirects Kyle's words (`desk_authorize_held_answer` answers
  `other_conversation`, naming the send's own, and the desk resumes there
  without logging or texting Kyle). It resumes by how far the send got
  (`resumed`, with its `authorized_at` and `sending_at`): record it if sent;
  reject (or follow a new approved or ignored state) if revoked or not
  sent. An `authorized` or `sending` attempt younger than the 60-second
  send reservation may be a duplicate delivery still running, so, as with
  follow-ups, a request that finds another one already started a send
  doesn't settle it: it logs and texts nothing and throws, so Twilio
  retries later. A stale `authorized` one is confirmed (a confirm that
  finds the row already moved returns `already_started` and throws the
  same way); only a stale `sending` counts as uncertain. An attempt that
  authorized the send and then failed before the Twilio call (its
  re-check threw) gives it back (`desk_release_held_answer` marks the row
  `released` while it is still `authorized`; it is never deleted, so it
  keeps its conversation and MessageSid) and throws. Twilio's immediate
  retry finds the send (`findHeldAnswerSend`), so it resumes on the same
  conversation however many alerts arrived since, and
  `desk_authorize_held_answer` checks the state, number and opt-out again,
  then authorizes the same row again (a fresh `authorized_at`), or revokes
  it when it can't be sent now. Twilio's retries all land within about 15
  seconds, so an answer whose every delivery died is left with no log row;
  the daily cron's backstop (`settleStaleHeldAnswers`,
  `desk_list_stale_held_answers`, `desk_settle_stale_held_answer`, from
  Kyle's reply and the answer kept on the send) settles every answer send
  past the reservation with no log row: never sent (`authorized` or
  `released`, revoked now; `revoked`; `not_sent`): the reply logged
  `held_not_sendable` and Kyle gets the not-sent notice; `sending`:
  recorded as an uncertain answer (answered unless the client texted
  again) and Kyle gets the uncertain notice; `sent` (only its log row was
  lost): recorded as answered the same way, with no notice. It never
  texts the client and never sends twice. Accepted: a re-check that
  committed but whose response was lost leaves the row `sending` with
  nothing sent; it is not released, every retry finds it in progress, and
  the backstop settles it a day later as an uncertain answer (Kyle gets
  the uncertain notice). It is never resent.
- Ignoring: IGNORE whose latest alert is a held-text alert, or `#H7
  IGNORE`, marks a `held` conversation `ignored` and texts nobody (outcome
  `ignored`). `desk_ignore_held_conversation` (the store's
  `ignoreHeldConversation`) takes the client's intake lock, checks the
  MessageSid first (a retry changes nothing, even when now routed to a
  newer alert), then writes the reply's log row and the state in one
  transaction. Ignoring an ignored conversation is harmless. IGNORE on an
  approved or answered conversation is rejected (`held_settled`, with a
  notice naming H7) and leaves it unchanged. IGNORE on an "[unknown]" alert
  is unchanged.
- Replies to a settled held conversation (plain, on its alert, or `#H7
  words`): approved, they are posted to and delivered on its Ticket like a
  reply to an assigned Unmatched text; answered, they answer again (it
  stays `answered`); ignored, nothing is sent and the reply is rejected
  (`held_ignored`) with a notice to Kyle. If the conversation is approved
  or ignored while an answer is being authorized
  (`desk_authorize_held_answer` returns `settled`), the reply follows its
  new state.
- Rejection reasons (`RelayReplyRejection` in `ports.ts`, the
  `relay_replies` CHECK): `no_recent_alert`, `unconfirmed_alert`,
  `unknown_ticket`, `empty`, `nothing_to_split`, `no_admin_profile`,
  `unmatched_text`, `already_assigned`, `not_held_alert`, `unknown_held`,
  `held_not_sendable`, `held_answered`, `held_ignored`, `held_settled`.
  `held_not_supported` stays in the CHECK for old rows only; never write
  it.

### Unmatched texts

A text to the Business number from a number not saved to any client is an
Unmatched text (GLOSSARY.md), recorded in `unmatched_texts` with sender,
body, time received, Twilio `MessageSid` and outcome (`pending`, `assigned`,
`ignored`). It is admin-only: RLS lets admins read it, only the service role
writes, and no portal or client code may touch it
(`src/app/__tests__/unmatchedTextsAdminOnly.test.ts`). Nothing is texted back
to the sender.

- Each new one sends Kyle an "[unknown]" Relay alert
  (`[unknown] +14785550999: …`, `formatUnmatchedAlert` in `rules.ts`), logged
  in `relay_alerts` with `unmatched_text_id` instead of `ticket_id`.
- Kyle assigns it to a client from `/admin/tickets/unmatched`
  (`POST /api/admin/unmatched-texts/[id]/assign`, with the contact name).
  One transaction (`desk_assign_unmatched_texts`) saves the number to
  `contact_phone_numbers` (refused if another client has it), opens a Text
  Ticket from the oldest pending text from that number (the rest join it),
  and links the inbound texts so replies go back by SMS; a failure leaves
  nothing, and a repeat finds it already assigned. Assignments are
  serialized per sender number (an advisory lock taken before any row
  lock), so two assignments of texts from one number can't deadlock. After the response the
  desk runs triage, the Notion task and the welcome text. No acknowledgement or Relay alert: Kyle acted himself. The
  next text from that number matches the client automatically.
- A text that arrives while Kyle assigns its number can't be left behind:
  the desk looks the number up first, so `desk_record_unmatched_text`
  takes the same per-number lock as the assignment and checks
  `contact_phone_numbers` again under it. If the number is now saved it
  writes nothing and returns `matched`, and the desk routes the text as a
  client text (the 3-day join rule, or a Held text).
- Ignoring one (the admin list's Ignore button,
  `POST /api/admin/unmatched-texts/[id]/ignore`, or an IGNORE Relay reply)
  only marks it `ignored`; nothing else happens.

Email replies and the admin Ticket page remain as backup reply paths.

### Texting opt-out and the welcome text

- Opt-outs live in `sms_consents`, the one consent and opt-out record (see
  "Legal pages and SMS consent"). STOP (and STOPALL, UNSUBSCRIBE, CANCEL,
  END, QUIT, REVOKE, OPTOUT) from any number appends an `sms_keyword` row
  with `consent = false`; START (YES, UNSTOP) appends one with
  `consent = true` (`recordTextKeywordConsent` in `production.ts`). HELP
  (INFO) records nothing. "Opted out" is `sms_is_opted_out` (the store's
  `isTextOptedOut`). Keywords are claimed in `inbound_texts` like any text,
  in the same transaction as the consent row (`desk_record_text_keyword`),
  so a retried webhook records once. The keyword lists are in
  `src/lib/ticketDesk/rules.ts` (`carrierKeyword`) and match Twilio's.
- This includes `KYLE_PERSONAL_PHONE`: his STOP stops his Relay alerts
  until his START.
- The desk never texts an opted-out number, or one saved with texting off
  (`texting_enabled = false`, status `texting_off`): acknowledgements,
  replies, Done notices, the welcome text, and any future text. Every desk
  text goes through `sendText` (or the guarded gateway inside
  `createTicketDesk`); never call the raw SMS gateway from new desk code.
  The exceptions are a text to a Ticket's client (Kyle's reply, the Done
  notice, the approval's acknowledgement), sent by `textReplyToClient` (or
  `textAcknowledgement`, SMS only), and
  Kyle's answer to a held text (`answerHeldConversation`, authorized by
  `desk_authorize_held_answer` instead, never emailed): each is authorized
  first by `desk_authorize_client_text`, which under the per-number advisory lock
  and the number's row lock checks the number is still that client's,
  texting is on and it isn't opted out, and records the send in
  `outbound_client_texts`. Then, immediately before the Twilio call,
  `desk_confirm_client_text` checks all of it again under the same locks
  (with the expected client) and turns the row into a short reservation
  (outcome `sending`, `sending_at`); Twilio gets the number it returns.
  The result is recorded after, except an unknown outcome
  (`providerOutcomeUncertain`): that row stays `sending`, never marked
  `not_sent`. Anything but `authorized` and then
  `confirmed` (or an error) emails the client instead, and a failed
  re-check marks the row `revoked`. `replace_contact_phones` takes the
  per-number lock for every number it saves or removes (sorted, before the
  per-client lock), and `desk_record_text_keyword` takes it too, so a
  move, removal, texting-off or STOP lands wholly before or after each
  check. While a reservation is live (until the result is recorded, at
  most 60 seconds), `replace_contact_phones` refuses with 55006 to remove
  that number or turn its texting off; the admin routes answer 409 and the
  admin saves again in a moment (`TEXT_IN_FLIGHT_MESSAGE`). Accepted
  risk: a STOP is never refused, so a STOP landing between the re-check
  and the Twilio call (well under a second) doesn't stop that text; Twilio
  Advanced Opt-Out blocks it once Twilio has processed the STOP. Twilio
  sends and Notion requests time out after 20 seconds
  (`TWILIO_SEND_TIMEOUT_MS`, `NOTION_REQUEST_TIMEOUT_MS`).
- Client setup: saving a new contact number with texting on, or turning
  texting on for a saved one (client creation or the client record), sends
  `WELCOME_TEXT` after the response, once per number
  (`contact_phone_welcome_texts`; removing a number clears it). A welcome
  that wasn't sent (gateway disabled, Twilio refusal) isn't recorded; one
  whose outcome is unknown (a timeout) is, so it is never resent. Kyle can
  resend it per number on the client record
  (`POST /api/admin/clients/[organizationId]/phones/welcome`).
- `sms_consents` and `contact_phone_welcome_texts` are service-role only,
  like `inbound_texts`.
- Nothing is texted unless `SMS_GATEWAY_MODE=live`; it defaults to
  `disabled`, which only logs.

#### Client texts and who sends them

Every text a client can get is a constant in `src/lib/ticketDesk/desk.ts`
and starts with the brand, because carriers compare the campaign's sample
messages with what is sent (`textOptOut.test.ts` pins the copy). Change a
constant only together with the Twilio campaign samples and, for the three
keyword replies, the Advanced Opt-Out settings.

| Text | Constant | Sent by |
| --- | --- | --- |
| Welcome (Client setup) | `WELCOME_TEXT` | the desk |
| New-Ticket acknowledgement | `TEXT_ACKNOWLEDGEMENT` | the desk, when Kyle approves a held text (bare `#ok` or the admin's Approve); never at intake |
| Done notice on a Text Ticket | `doneText(number)` | the desk |
| Kyle's replies on a Text Ticket | his own words | the desk |
| Kyle's answer to a held text | his own words | the desk (no email fallback) |
| STOP confirmation | `TEXT_STOP_REPLY` | Twilio Advanced Opt-Out |
| START confirmation | `TEXT_START_REPLY` | Twilio Advanced Opt-Out |
| HELP reply | `TEXT_HELP_REPLY` | Twilio Advanced Opt-Out |

Twilio owns the keyword replies. Its Messaging Service always answers STOP,
START and HELP on a long code (the keywords are reserved and can't be
removed), with its generic default text unless Advanced Opt-Out is on, and
after a STOP it refuses every send to that number (error 21610). A desk
reply would therefore be a second confirmation, or fail. The desk sends
none and only records consent.

Twilio setup (Messaging Service → Opt-Out): turn **Advanced Opt-Out on** and
set the Standard Opt-Out keywords to:

- Opt-Out: `stop, stopall, unsubscribe, cancel, end, quit, revoke, optout`,
  message `TEXT_STOP_REPLY`.
- Opt-In: `start, yes, unstop`, message `TEXT_START_REPLY`.
- Help: `help, info`, message `TEXT_HELP_REPLY`.

Twilio still posts these texts to the webhook, so the desk records them.
Keep the keyword lists in step with `carrierKeyword`.

### Logged tickets

A Logged ticket (Channel `logged`) is one Kyle creates from a text sent to his
personal phone. It is silent: every client-facing send, email or text, must
check `messagesClient(channel)` in `src/lib/ticketDesk/rules.ts`, so no
acknowledgement, reply delivery (email or SMS), or Done notice reaches the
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
is `src/data/knowledge/ticket-triage.md`.

#### Notion sync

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
a Done Ticket (`desk_post_ticket_reply`, `desk_append_client_text`) marks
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

#### Logging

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

### Authentication and passkeys

Supabase Auth supplies sessions and role profiles. WebAuthn routes live under
`src/app/api/auth/passkey/`; registration and management are exposed in portal
and admin security settings. Keep service-role credentials server-only. Do not
log secrets, challenges, magic links, or full authentication assertions.

## Database work

Use a new timestamped file in `supabase/migrations/` for schema changes. Do not
rewrite an applied migration. `20261202160000_sms_consents.sql` (#175) is
applied in production: never edit it; a change to `sms_consents` goes in a
new migration. Several unapplied migrations (`20261202120000` to
`20261202150000`) are dated before it, so `supabase db push` refuses them
until run as `supabase db push --include-all`; run `supabase migration
list` first to see exactly which older files it will apply. Preserve RLS
and grants, and consider both admin
and organization-member access for CRM tables. Grant table privileges
explicitly (`grant select ... to authenticated` next to the RLS policies for
anything the signed-in connection reads); new tables don't get default
grants on every project. An insert policy on a child table (a message, a
note) checks that the parent row belongs to the same organization, not
just the row's own `organization_id` (see
`20261203120000_ticket_messages_insert_same_org.sql`).

`supabase/tests/run-ticket-desk-tests.sh` (Docker; `sg docker -c '...'` if
needed) applies every migration in order to a throwaway Supabase Postgres
and runs `sms_consents.test.sql` and `ticket_desk.test.sql` (the desk's
transactional functions and grants, plus two-connection races through
`dblink`, such as a number moved while a client text is authorized, or
two texts from one client opening Tickets at once). Run it after changing
a migration. `run-sms-consents-tests.sh` runs only the `sms_consents` tests.
Never point it at a real project.

`retell_calls` is deliberately retained (#163): the Retell voice agent is
retired, but that table was never created by a migration in this repo, so
none drops it.

## Client workspace

`PortalNavigation` links Home, Support, and Settings. The portal home shows
recent support only. New tickets are created at `/portal/tickets/new`;
`/portal/tickets` is searchable support history with open and all views.
Replies stay below the conversation. Keep portal surface styling scoped under
`.client-workspace` / `.client-panel`, and reuse the ticket and assistant
components instead of introducing new write paths. Client reads must use the
signed-in client's RLS-scoped connection; never expose internal notes or AI
triage output to clients.

## Admin workspace

Admin navigation lives in `AdminNavigation`; the authenticated layout provides
its persistent sidebar and compact header, and links Overview, Tickets,
Clients, and Settings. Client profiles use `WorkspaceTabs`, which supports
keyboard navigation and retains mounted form state when changing tabs. New
clients are created contact-only at `/admin/clients/new`.
The Tickets page links the texts waiting on Kyle beside the queue: Unmatched
texts (`/admin/tickets/unmatched`) and Held texts (`/admin/tickets/held`),
each with its waiting count.
The held-text tab is the backstop for held texts Kyle missed on his phone or
that are past the 7-day SMS window (held texts never expire). It is
server-rendered from the admin's own RLS session (`listHeldConversations` in
`src/lib/heldTextsAdmin.ts`): open conversations first, then the latest 50
approved, answered and ignored ones for the record, each with the client, its
`H` number, the texts and their times, Kyle's answers (`held_answers`) and
the state. Approve and Ignore (`HeldTextActions`, open conversations only)
post to `POST /api/admin/held-texts/[id]/approve` and `/ignore`, which only
authenticate an admin, validate the id and call the desk's `approveHeldText`
/ `ignoreHeldText`. Approve runs the same approval as `#ok` with no Relay
claim and no words (`settledBy` the admin): no reply row, the bare
`TEXT_ACKNOWLEDGEMENT` (SMS only), and an `approval` follow-up (triage, then the Notion
task) with no numbered alert. Ignore marks it `ignored` and records who
settled it. An already settled conversation answers 409 with its state
(`already_approved` also returns its Ticket and resumes an unfinished
follow-up); ignoring an ignored one is harmless. The page uses no browser
API beyond `fetch` and the router, so it is Safari-safe
(`src/app/admin/tickets/held/__tests__/HeldTextActions.test.tsx`).
The admin layout alone links the installable web-app manifest
(`/admin.webmanifest`, defined in `src/lib/adminManifest.ts`; icons in
`public/icons/`). Its Web Share Target is a POST to `/api/share-target`,
which puts the shared text in short-lived httpOnly cookies scoped to
`/admin/tickets/new` and redirects there with only an opaque `?share=`
reference (`src/lib/sharedTextHandoff.ts`); the middleware keeps that query
string through the login redirect. Client text never goes in a URL. Logging
the Ticket clears the cookies. The screen asks
`/api/admin/tickets/logged/suggest` for an AI client and title
(`src/lib/loggedTicketSuggestion.ts`), which Kyle can change before confirming.
Keep admin surface styles scoped under `.admin-workspace` or `.admin-panel`;
shared portal forms must retain their client behavior. Ticket reply composition
belongs below the conversation, with secondary editing and AI instructions
available through disclosures.

## UI and content

Tailwind CSS 4 tokens and global component classes live in
`src/app/globals.css`. The core palette is rich black, Oxford blue, Penn blue,
Lapis Lazuli, Blue NCS, and the three text colors defined there. Reuse those
tokens and existing component patterns before adding new visual primitives.

Public navigation and portfolio copy are data-driven where possible. Update
`src/data/` rather than duplicating content inside components.

## Next.js and TypeScript

- TypeScript is strict; avoid weakening types or adding broad assertions.
- This repository uses Next.js 16. Read the relevant local documentation in
  `node_modules/next/dist/docs/` before relying on remembered framework APIs.
- Prefer Server Components. Add `"use client"` only where browser APIs, state,
  or event handlers require it.
- Follow existing API response and auth helpers instead of inventing parallel
  patterns.

## Verification

Verify the relevant public, client, or admin flow at mobile and desktop widths
for UI work. Pay particular attention to ticket authorization and client
visibility when those areas change. Report any check that could not
be run because it needs external credentials or deployed infrastructure.

## Agent skills

### Issue tracker

GitHub Issues on `kgreer0210/kyle-portfolio-project`. See
`docs/agents/issue-tracker.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the repo root and ADRs in `docs/adr/`. See
`docs/agents/domain.md`.

## Cursor Cloud specific instructions

Cloud agents install dependencies with `npm ci` (`.cursor/environment.json`).
The repo does not pin a Node version (no `.nvmrc`, and `engines` does not set `node`). CI uses
Node 22, which matches the default Cloud Agent image, so install does not
switch Node versions. The root `Dockerfile` is the production image (`node:20`)
and is not the agent base image. `package.json` pins `packageManager` to
`npm@12.2.3` and `engines.npm` to the same version. Node stays unpinned.
CI applies the packageManager pin with `corepack enable npm` before `npm ci`.

Agents use a Supabase **dev** project. Never use the production service-role
key. `.env.example` lists variable names with empty values. Put secret values
in the Cloud Agent secret store, not in the repo.

Public / non-secret:

- `NEXT_PUBLIC_SITE_URL`
- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` or `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
  (either one is the client key)
- `CONTACT_EMAIL`
- `CRM_ADMIN_EMAILS`
- `WEBAUTHN_ORIGIN`
- `WEBAUTHN_RP_ID`
- `WEBAUTHN_RP_NAME`
- `NEXT_PUBLIC_GA_MEASUREMENT_ID` (GA4; tag omitted when unset)
- `NOTION_TASKS_DATABASE_ID` (server-only; the HQ Tasks database ID)

Chat abuse protection (add values in the secret store). A missing site key,
secret, or hostname list bypasses Turnstile with a diagnostic log. A missing
`RATE_LIMIT_SECRET` keeps Turnstile but falls back to per-instance in-memory
rate limits, also with a diagnostic log:

- `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (public) and `TURNSTILE_ALLOWED_HOSTNAMES`
  (exact hostnames, comma-separated, no wildcards)
- Secret: `TURNSTILE_SECRET_KEY`, `RATE_LIMIT_SECRET`

Secret:

- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_SECRET_KEY`
- `RESEND_API_KEY`
- `RESEND_WEBHOOK_SECRET`
- `OPENROUTER_API_KEY`
- `DISCORD_WEBHOOK_URL`
- `WEBAUTHN_CHALLENGE_SECRET`
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID`
- `TWILIO_BUSINESS_NUMBER`, `KYLE_PERSONAL_PHONE` (E.164; server-only, never
  `NEXT_PUBLIC_`, and not `PHONE_E164` from `src/data/contact.ts`). Live
  sends set `From` to the Business number, so it must be in the Messaging
  Service's Sender Pool; without it, nothing is sent.
- `NOTION_API_TOKEN` (Notion internal integration token, shared with the HQ
  Tasks database; server-only)
- `CRON_SECRET` (bearer secret for `/api/cron/*`; Vercel Cron sends it)

Names checked against `process.env` reads:

- The client key also accepts `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY`,
  after the anon key and publishable key (`middleware.ts`,
  `src/lib/supabase/env.ts`). Set one of the three.
- The service credential accepts either `SUPABASE_SERVICE_ROLE_KEY` or
  `SUPABASE_SECRET_KEY` (`src/lib/supabase/env.ts`). Use the dev project's key.
- Inbound ticket replies also read `INBOUND_REPLY_DOMAIN` (non-secret) and
  `INBOUND_REPLY_SECRET` (secret) in `src/lib/inboundEmail.ts`. Both are
  optional; replies stay link-only until they are set.
- `WEBAUTHN_RP_ID`, `WEBAUTHN_RP_NAME`, and `WEBAUTHN_ORIGIN` fall back to the
  production host when unset (`src/lib/webauthn/config.ts`). Set them for the
  dev origin.
- `NEXT_PUBLIC_SITE_URL` falls back to the production site URL when unset
  (`src/lib/crm.ts`).
- Texting reads the Twilio names above in `src/lib/twilio.ts`. Without
  `TWILIO_AUTH_TOKEN` the inbound webhook answers 503. `SMS_GATEWAY_MODE`
  (non-secret) is `disabled` by default, which logs texts instead of sending
  them; set it to `live` only after A2P 10DLC approval.
- Notion sync reads `NOTION_API_TOKEN` (secret) and `NOTION_TASKS_DATABASE_ID`
  (non-secret: the HQ Tasks database ID) in `src/lib/notionTasks.ts`. Both are
  optional; sync is off until both are set.
- Sentry is not configured through environment variables.

There is no `typecheck` script. CI and cloud agents typecheck with
`npx tsc --noEmit`.

```bash
npm run lint
npx tsc --noEmit
npm test
npm run build
```
