_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for client texts, the Inbox, Relay alerts, unmatched texts, and the texting opt-out and welcome text (ADR-0003)._

## Client texts (Business number)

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
`receiveClientText`, or `receiveKylePhoneText` for texts from
`KYLE_PERSONAL_PHONE` (see "Relay alerts and Kyle's phone"):

- The sender is matched to a client by `contact_phone_numbers`. A text from
  a number not saved to any client becomes an Unmatched text (see
  "Unmatched texts" below). Carrier keywords (STOP, START, HELP, ...) never
  reach a conversation or a Ticket; see "Texting opt-out" below. A one-word
  "Yes" is normally an ordinary text, with the same intake and Relay alert.
- A saved client's text is written in one transaction,
  `desk_receive_client_text` (the store's `receiveClientTextIntake`), under
  the number's advisory lock and the per-client intake lock
  `'text_intake:' || organization_id`. It claims the `MessageSid` in
  `inbound_texts` (service-role only), saves the text to the client's
  conversation (`text_conversations`, `text_conversation_messages`), and
  decides where it goes:
  - `joined`: the client has an Open or Waiting-on-client Ticket that isn't
    a Logged ticket, so the text joins the most recently active one as a
    Ticket message (Waiting reopens to Open). Logged tickets are skipped
    because they are silent and Kyle couldn't answer the text there. This
    narrows ADR-0003's rule that a text joins the client's Open or
    Waiting-on-client Ticket. `20270102194040_text_intake_skips_logged.sql`
    makes the change; code deployed before it keeps working either way.
  - `pending`: otherwise it is a Pending text in the client's current
    Pending group (`pending_group_id`: the group of the client's latest
    still-pending text, or a new one), for Kyle to handle in the Inbox
    (see "Inbox" below). No Ticket, triage or Notion task. A text left
    pending because it arrived after Kyle's page loaded keeps that group
    open, so the next text joins it.
  - `duplicate`: the `MessageSid` was already claimed; a retried webhook
    writes nothing.
  - `rerouted`: the number left that client after the desk's lookup (an
    admin removed or moved it). Nothing is written, and the desk routes
    the text again from a fresh lookup (the new client, or Unmatched);
    after three changes in a row it throws so Twilio retries.

  An interrupted request leaves nothing behind, so the replay does the
  work; never claim a text in one write and act on it in another. The
  client gets no automated reply. Kyle's Relay alert follows the commit and
  never throws. Carrier keywords (`desk_record_text_keyword`) and Unmatched
  texts (`desk_record_unmatched_text`) are claimed the same way.
  `desk_append_client_text` and `desk_open_text_ticket` stay in the
  database, unused: a text never opens a Ticket on arrival.
- Kyle's public replies on a Text Ticket, or on a Portal or Email Ticket
  that a client has texted into (on arrival or through Add to Ticket), go
  from the admin Ticket page to the number that last texted about it, as an
  SMS from the Business number, instead of a client email. Once a client
  has texted into a Ticket, later replies go by text too, even after a
  portal or email message. The send button names that number. The number must still be saved to the
  Ticket's client with texting on; a former contact, a number now saved to
  another client, an opted-out number, or any send failure gets the client
  email instead. The Done notice does the same on a Text Ticket
  (`doneText`); on a Portal or Email Ticket it is always an email. A failed
  lookup of the number or its owner counts as not sent: the client is
  emailed, never skipped. A texted reply is also saved in the client's
  conversation with its `MessageSid` (`desk_record_ticket_reply_text`), so
  it shows in the Inbox with its delivery status; a reply that went by
  email instead is saved there as `email_fallback` ("Sent by email
  instead") only once every audience's email went out. When the text and
  the email both fail, or the text fails and there is nobody to email, the
  reply shows as not delivered in the admin Ticket chat. Try again runs the
  same checks and delivery again, or only emails the remaining audience
  when one already got it (see "Reply delivery and Done notice retries" in
  `docs/domain/tickets.md`). A texted reply carries only Kyle's words, with
  no files and no mention of them, so the reply box warns him when he
  attaches files. The fallback email names them.
- Client emails (replies, Done notices, and these fallbacks) go to the
  organization's portal members plus its primary contact email from Client
  setup, deduplicated ignoring case (`listClientEmails`), so a client
  created without a portal invite still gets them. A failed lookup is an
  error, never an empty list. Inbound email accepts
  replies only from active portal members (admin senders are refused;
  see `docs/domain/tickets.md`), so the desk sends one email per
  audience (`DeskEmail.audience`): `portal` members get the reply
  invitation and the signed reply address; `direct` contacts (a primary
  contact who isn't a member, or a disabled member) get no reply address,
  no portal link and no "reply to this email", only "text me at
  (478) 777-5799 or email me at kylegreer@kygrsolutions.com"
  (`src/lib/crm-notifications.ts`). A `direct` contact's reply email holds
  the whole reply and names any attached files without linking to them
  (see "Reply delivery and Done notice retries" in
  `docs/domain/tickets.md`). A refused reply to a Ticket's signed
  reply address sends Kyle one Relay alert and never emails the sender.

## Inbox (ADR-0003)

Kyle answers client texts from the admin Inbox. `/admin/inbox` lists the
clients who have texted, latest text first, with their Pending text counts
(the nav's Inbox link shows the total). `/admin/inbox/[organizationId]` is
one client's conversation (the latest 200 texts) in the shared chat view
(`src/components/crm/chat/`, `InboxConversationChat`). Reads are in
`src/lib/inbox.ts` and are admin-only: no portal page or `"use client"`
file may query `text_conversations` or `text_conversation_messages`
(`inboxAdminOnly.test.ts`). The page refreshes after each action; there
are no live updates. Every action is a route under
`/api/admin/inbox/[organizationId]/` that calls one desk entry point:

- `reply` → `replyInConversation`: a quick reply, texted from the Business
  number to the number that last texted, with no Ticket. The number must
  still be saved to the client with texting on and not opted out; there is
  no email fallback, so anything else is "Not sent" with its reason
  (`no_number`, `opted_out`, `texting_off`, `failed`). The reply carries
  the number its send button showed (`expectedTo`): if another number
  texted since the page loaded, nothing is sent and the route answers 409
  (`number_changed`); the page refreshes to name the new number and keeps
  the draft. The reply number is read apart from the 200 texts shown (the
  latest inbound text with a number, `created_at desc, id desc`, as the
  desk picks it). Each draft carries a `requestId`, so a double-submit sends
  once: a repeat answers ok only once the first has Twilio's MessageSid;
  while it is still going out (unfinished, claimed under a minute ago) it
  answers 409 `in_flight`, and with no MessageSid otherwise (it timed out,
  or its request died) 409 `unknown`, never ok. The same `requestId` with
  another body or from another client is a 409 `conflict`. The composer
  (`ChatComposer`) keeps the `requestId` while the draft is unchanged, so
  after a lost connection (its outcome unknown; the box says so) the same
  text can be sent again without going out twice; an edited draft, or a
  409 `conflict` or `unknown`, starts a new one. Right before
  the Twilio call the claim is re-checked under the number's lock
  (`desk_confirm_conversation_text`, as Ticket replies are, see "Texting
  opt-out") and becomes a short reservation (`sending_at`) that Client
  setup respects; a number removed, moved, set to texting off or opted
  out between the claim and the send is "Not sent" with its reason. A
  sent reply (or one whose send timed out and may have gone out) marks
  the client's Pending texts answered: those pending when it was claimed
  and no newer than the newest text the page showed
  (`answers_pending_ids`), so a text that arrived after the page loaded,
  or one assigned from Unmatched while it sends, stays pending. A send stopped before Twilio (a failed re-check) is
  "Not sent". A text Twilio took is reported sent even if recording it
  fails (the record is tried twice); the row then has no MessageSid and
  reads "Status unknown". Outbound texts record the configured Business
  number as `from_number`.
- `dismiss` → `dismissPendingTexts`: No reply needed silently archives the
  client's current Pending group, up to the newest text the page showed.
  Safe to repeat.
- `convert` → `convertPendingTexts`: Convert to Ticket opens a Text Ticket
  (editable title, `textTicketTitle` by default) from the group's texts
  that are in no Ticket (pending, answered or archived), in one
  transaction (`desk_convert_pending_texts`, under the client's intake
  lock). The Ticket opens at the first text's received time (its opener),
  with the convert as its last activity. No client message and no alert. Triage and the Notion task run
  after the response as a `convert` follow-up (below).
- `attach` → `attachPendingTexts`: Add to Ticket moves the same texts into
  one of that client's Tickets (`desk_attach_pending_texts`). A
  Waiting-on-client or Done Ticket reopens to Open, and a Done one's Notion
  task goes back to To do, as a client message does. No alert or client
  message. Texts may be added to a Logged ticket, which stays silent: its
  admin page then points Kyle to the client's Inbox conversation to answer.
- `retry` → `retryText`: Try again on an outbound text Twilio reported
  failed or undelivered sends it as a new outbound text (`retry_of_id`;
  same body, number and Ticket) and leaves the failed one as it was. Each
  failed text is retried once (a double-submit gets the first retry, as
  `in_flight` or `unknown` like a quick reply's repeat until it has a
  MessageSid); no email fallback. It is re-checked and reserved before the
  send like a quick reply, and the re-check also checks the original under
  its row lock: if a late callback moved it past failed (say `delivered`),
  the retry's claim is deleted and nothing is sent (`not_retryable`). A retried quick reply answers what the original
  answered (its `answers_pending_ids`), not texts that came in since; a
  retried Ticket reply doesn't mark Pending texts answered.

Reply, No reply needed, Convert and Add to Ticket each carry what the page
showed (`seen`): the ID of its newest client text and how many client texts
the conversation had up to it. The database checks this under the client's
intake lock, in `(created_at, id)` order (`desk_check_seen_texts`). A reply
and No reply needed act only up to that text, so a newer one is still
pending when the page refreshes. The action bar then counts both, as in
"1 pending text · 4 texts in no Ticket", and the Convert and Add to Ticket
panels say that every text in the group moves. Convert and Add to Ticket
always move the whole group, so they refuse while the group has a newer text. A text
assigned from Unmatched keeps its received time and can land before that
ID; the count then differs, and any action that would touch texts up to
the ID is refused (a reply is refused either way). A missing ID, as from a
tab opened before this shipped, or one that isn't a client text in that
conversation is refused too. Each refusal changes and sends nothing and
answers 409 `stale_view`; the page refreshes and keeps Kyle's draft or
title. A repeated `requestId`, a changed reply number, and a Convert or
Add to Ticket of a group already in a Ticket keep their earlier answers.
`20270102194070_inbox_seen_texts.sql` adds these overloads and must be
applied before this code is deployed; the older overloads stay for the
code deployed before it.

The action bar (Convert to Ticket, Add to Ticket, and while pending No
reply needed) acts on the client's current Pending group (the group of
its latest still-pending text, found among all its texts, not only the
200 shown) or, when nothing is pending, its latest group shown, while any
of its texts is in no Ticket. Older groups with texts still in no Ticket are
listed under "Earlier texts in no Ticket", each with its own Convert and
Add to Ticket. Group counts and titles are read whole, apart from the
200 texts shown. Convert and Add to Ticket never move a text that is
already in a Ticket, so a double-submit returns the first result.

Delivery status: quick replies, texted Ticket replies and retries set each
message's Twilio `StatusCallback` to
`${NEXT_PUBLIC_SITE_URL}/api/twilio/status`. That route
(`src/app/api/twilio/status/route.ts`) verifies the signature against
exactly that URL, then calls `recordTextDelivery`, which applies the status
forward only by `MessageSid` (queued/accepted/sending < sent <
failed/undelivered < delivered; Twilio's `canceled` counts as failed) and
ignores statuses it doesn't know. Twilio can post before the desk has
saved the SID: such a status is kept, forward only, in
`text_delivery_early_statuses` (service role only) and applied when the SID
is saved; the callback and the save serialize on the advisory lock
`'text_delivery:' || SID`. The daily cron deletes staged statuses no text
picked up within 7 days (`sweepStagedTextDeliveries`). Bubbles show
Sending, Sent, Delivered, Not delivered (red) with the reason and Try
again, or, for an outbound text with no status, Sending while its send is
under way (not finished, claimed under 60 seconds ago, as the desk counts
a claim in flight) and Status unknown after (`textChatDelivery`). A 2xx
from Twilio with no usable MessageSid counts as an unknown outcome (the
claim is kept), never "Not sent". Welcome texts, Done notices,
Relay alerts and the auto-answer set no callback. A Ticket reply that never
reached Twilio or Resend uses the same Not delivered and Try again pattern
from `ticket_deliveries`.

Follow-ups (`ticket_follow_ups`): the steps a new Ticket still owes after
its transaction (triage, the Notion task, and for an older assignment the
welcome text). A Convert makes a `convert` one. Unmatched assignments no
longer make one, so only assignments from before the Inbox have
`assignment` rows; `split` rows (the retired Relay `#new`) are never
resumed. Follow-ups are claimed with `desk_claim_ticket_follow_up` (a
10-minute lease). Triage's result is saved on the follow-up
(`ticket_follow_ups.triage`) before the Ticket is marked triaged, so a
resume after triage still has the Notion summary. The follow-up is marked
done only when triage ran (a failed run or save leaves the Ticket untriaged
and is run again; triage that is off counts as done) and the Notion task
and welcome text didn't fail; otherwise it stays open. A welcome text
skipped because the number has no recorded SMS consent isn't a failure, so
it doesn't keep the follow-up open; a failed consent lookup is a failure
and does. A provider error
whose outcome is unknown (`providerOutcomeUncertain` in `rules.ts`: a
timeout, a lost connection, or a 408/500/502/504) counts as possibly done,
never as failed. Converting the same texts again (or assigning such an
older Unmatched text again) resumes the unfinished steps, and the daily
cron (`/api/cron/notion-sync`, `resumeUnfinishedFollowUps`) resumes
`assignment` and `convert` follow-ups left unfinished in the last 7 days.
The cron runs `syncNotionTasks` first and gives the sweep a deadline inside
`maxDuration`, so a slow sweep never delays closing Tickets done in Notion.
Failed Done notices are retried under that same deadline, before the
follow-ups (`retryFailedDoneNotices`).
Any route that can run triage must be in `outputFileTracingIncludes` in
`next.config.ts` (it reads `ticket-triage.md`).

## Relay alerts and Kyle's phone (ADR-0003)

Kyle gets no Ticket emails. His personal phone (`KYLE_PERSONAL_PHONE`) gets
Relay alerts only; he replies from the admin. Alerts go out for:

- A client's text to the Business number, joined or Pending:
  `[#12 Acme · Jane Doe] can you swap the hero image?` (the Ticket number
  only when it joined one) with an excerpt of about 80 characters and a
  link on the next line to the Ticket or the client's Inbox conversation
  (`formatClientTextAlert`). Every client text alerts, or nobody would
  see it.
- A new Portal Ticket and a client's portal or email reply, on any Channel
  except Logged: `[#12 Acme] …` with an excerpt of about 80 characters
  and the admin Ticket link on the last line (`formatRelayAlert`). A new
  Ticket's alert is sent after triage and carries its triage flags (`⚠
  likely out of scope`, `⚠ urgent`, `⚠ major work`, `⚠ missing info`) on
  the line before the link; later alerts don't.
- An email reply, or some of its files, that wasn't saved:
  `[#12 Acme] Email reply not saved: …` (see `docs/domain/tickets.md`).
- An Unmatched text: `[unknown] +14785550999` and a link to the Unmatched
  list, with no excerpt (`formatUnmatchedAlert`).
- A Bank document a client sent through their Upload link:
  `[Acme] Bank document received` and a link to the client's Bank
  documents tab, never the file (`formatBankDocumentAlert`; see
  `docs/domain/bank-documents.md`).

Nothing Kyle does himself alerts him (a Convert, an assignment, a Logged
ticket). Formats and flags live in `src/lib/ticketDesk/rules.ts`. Each
alert is logged in `relay_alerts` (Ticket, message, Pending text
`conversation_message_id` or `unmatched_text_id`, text, time sent, Twilio
SID; admins read, service role writes). The row is written as `pending`
right before the send (`startRelayAlert`; if that write fails nothing is
sent) and finished with Twilio's answer after it (`finishRelayAlert`). An
alert the gateway didn't send (`SMS_GATEWAY_MODE` not `live`) or Twilio
refused is logged for the record; one suppressed because Kyle's phone
opted out is not. Without `KYLE_PERSONAL_PHONE`, no alerts are sent.

A text from `KYLE_PERSONAL_PHONE` to the Business number
(`receiveKylePhoneText`) never reaches a client:

- A carrier keyword (STOP, START, HELP, ...) is handled as from any number
  (consent row; Twilio sends the reply). The same rules for `OptOutType`
  and a one-word "Yes" apply, so a "Yes" that isn't an opt-in gets the
  auto-answer.
- Anything else is claimed by its `MessageSid` in `inbound_texts` (linked to
  nothing) and answered once with `kylePhoneAutoAnswer` (the Inbox link).
  Nothing else is written; a retried webhook finds the claim and sends
  nothing. The answer goes out after the claim, so a failed send is logged,
  never repeated.

The Relay reply path (replying to an alert by text, with plain, `#12`,
`#new` and IGNORE routing) is retired. `relay_replies` and its rows stay as
read-only history, and `desk_split_text`, `desk_post_relay_reply` and
`desk_ignore_unmatched_text_by_relay` stay in the database, uncalled.

## Unmatched texts

A text to the Business number from a number not saved to any client is an
Unmatched text (GLOSSARY.md), recorded in `unmatched_texts` with sender,
body, time received, Twilio `MessageSid` and outcome (`pending`, `assigned`,
`ignored`). It is admin-only: RLS lets admins read it, only the service role
writes, and no portal or client code may touch it
(`src/app/__tests__/unmatchedTextsAdminOnly.test.ts`). Nothing is texted back
to the sender. Each new one sends Kyle an `[unknown]` Relay alert (above),
logged with `unmatched_text_id`.

- Kyle assigns it to a client from `/admin/tickets/unmatched`
  (`POST /api/admin/unmatched-texts/[id]/assign`, with the contact name;
  desk `assignUnmatchedText`). One transaction
  (`desk_assign_unmatched_texts_to_conversation`) saves the number to
  `contact_phone_numbers` (refused if another client has it) and moves
  every pending Unmatched text from that number, oldest first, into the
  client's conversation as Pending texts (in the client's current Pending
  group, under the client's intake lock) with their inbound texts linked;
  a failure leaves nothing, and a repeat finds it already assigned. No
  Ticket, triage, Notion task or alert until Kyle converts them in the
  Inbox. Assignments are serialized per sender number (an advisory lock
  taken before any row lock), so two assignments of texts from one number
  can't deadlock. After the response the desk sends the welcome text if
  the number was newly saved and has recorded SMS consent (once per
  number). An ordinary Unmatched text isn't consent. Assigning again sends a welcome that failed or was skipped,
  if the number has consent by then. The page then shows the result with a link to the
  client's conversation. The next text from that number matches the client
  automatically. (`desk_assign_unmatched_texts`, which opened a Ticket,
  stays in the database unused; a repeat of such an older assignment still
  resumes its follow-up.)
- A text that arrives while Kyle assigns its number can't be left behind:
  the desk looks the number up first, so `desk_record_unmatched_text`
  takes the same per-number lock as the assignment and checks
  `contact_phone_numbers` again under it. If the number is now saved it
  writes nothing and returns `matched`, and the desk routes the text as a
  client text (joined to an open Ticket, or Pending).
- Ignoring one (the admin list's Ignore button,
  `POST /api/admin/unmatched-texts/[id]/ignore`, desk `ignoreUnmatchedText`)
  only marks it `ignored`; nothing else happens.

## Texting opt-out and the welcome text

- Opt-outs live in `sms_consents`, the one consent and opt-out record (see
  "Legal pages and SMS consent"). STOP (and STOPALL, UNSUBSCRIBE, CANCEL,
  END, QUIT, REVOKE, OPTOUT) from any number appends an `sms_keyword` row
  with `consent = false`; START (UNSTOP, and YES only as described below)
  appends one with
  `consent = true` (`recordTextKeywordConsent` in `production.ts`). HELP
  (INFO) records nothing. "Opted out" is `sms_is_opted_out` (the store's
  `isTextOptedOut`). Keywords are claimed in `inbound_texts` like any text,
  in the same transaction as the consent row (`desk_record_text_keyword`),
  so a retried webhook records once. The keyword lists are in
  `src/lib/ticketDesk/rules.ts` (`carrierKeyword`) and match Twilio's
  defaults.
- Twilio's `OptOutType` field (`STOP`, `START` or `HELP`) says what
  Advanced Opt-Out did with a text. Twilio adds it only when Advanced
  Opt-Out is on and matched one of its keywords. The webhook passes it to
  the desk, which follows it even for a word it doesn't know or a text with
  media (`inboundKeyword`). `sms_consents` accepts only the known keywords,
  so a custom keyword is stored as `STOP` or `START` and an opt-out is
  never lost. If the field and a known keyword ever disagree, STOP wins,
  then HELP. Without the field, or with a value the desk doesn't know, the
  keyword lists decide as before.
- A one-word "Yes" is usually a client's answer, so the desk delivers it as
  an ordinary text (joined to a Ticket, a Pending text, or an Unmatched
  text, with the Relay alert) and records no consent row. The one exception
  is a "Yes" that arrives with `OptOutType=START` from a number that is
  opted out: Twilio has opted that number back in, so the desk records a
  `YES` opt-in and doesn't deliver the text. When `OptOutType` is absent,
  "Yes" never clears a STOP, because with Advanced Opt-Out on that means
  Twilio didn't treat it as an opt-in. The text reaches Kyle and the number
  stays opted out until START. If Advanced Opt-Out were off, Twilio's
  default handling would opt the number back in without sending the field,
  and the desk would keep it opted out, which errs on the side of not
  texting. A retried "Yes" may find the opt-out state changed, but both
  paths claim the same `MessageSid`, so the retry writes nothing.
- This includes `KYLE_PERSONAL_PHONE`: his STOP stops his Relay alerts
  until his START.
- The desk never texts an opted-out number, or one saved with texting off
  (`texting_enabled = false`, status `texting_off`): replies, Done notices, the welcome text, and any future text. Every desk
  text goes through `sendText` (or the guarded gateway inside
  `createTicketDesk`); never call the raw SMS gateway from new desk code.
  The exceptions re-check under the number's lock instead: an Inbox quick
  reply or Try again (`sendClaimedText`: `desk_confirm_conversation_text`
  re-checks the claim and reserves it with
  `text_conversation_messages.sending_at`, cleared when the claim is
  finished), and a text to a Ticket's client (Kyle's reply, the Done
  notice), sent by `textReplyToClient`: it is authorized first by
  `desk_authorize_client_text`, which under the per-number advisory lock
  and the number's row lock checks the number is still that client's,
  texting is on and it isn't opted out, and records the send in
  `outbound_client_texts`. Then, immediately before the Twilio call,
  `desk_confirm_client_text` checks all of it again under the same locks
  (with the expected client) and turns the row into a short reservation
  (outcome `sending`, `sending_at`); Twilio gets the number it returns.
  The result is recorded after. Anything but `authorized` and then
  `confirmed` (or an error) emails the client instead, and a failed
  re-check marks the row `revoked`. `replace_contact_phones` takes the
  per-number lock for every number it saves or removes (sorted, before the
  per-client lock), and `desk_record_text_keyword` takes it too, so a
  move, removal, texting-off or STOP lands wholly before or after each
  check. While a reservation is live (either kind, until the result is
  recorded, at most 60 seconds), `replace_contact_phones` refuses with
  55006 to remove that number or turn its texting off; the admin routes answer 409 and the
  admin saves again in a moment (`TEXT_IN_FLIGHT_MESSAGE`). Accepted
  risk: a STOP is never refused, so a STOP landing between the re-check
  and the Twilio call (well under a second) doesn't stop that text; Twilio
  Advanced Opt-Out blocks it once Twilio has processed the STOP. Twilio
  sends and Notion requests time out after 20 seconds
  (`TWILIO_SEND_TIMEOUT_MS`, `NOTION_REQUEST_TIMEOUT_MS`).
- Client setup: saving a new contact number with texting on, or turning
  texting on for a saved one (client creation or the client record), sends
  `WELCOME_TEXT` after the response if the number has recorded SMS consent,
  once per number
  (`contact_phone_welcome_texts`; removing a number clears it). A welcome
  that wasn't sent (no consent, gateway disabled, Twilio error) isn't
  recorded. Kyle can resend it per number on the client record
  (`POST /api/admin/clients/[organizationId]/phones/welcome`).
- Every welcome text needs recorded SMS consent: `sms_consent_status` (the
  store's `getSmsConsentStatus`) must answer `opted_in`, which means a
  checked `/sms` form or a START-type keyword and no outstanding STOP.
  `welcomeContactNumber` and `resendWelcomeText` check it before anything
  else, so client creation, saving numbers, resends, Unmatched assignments
  and older follow-ups are all covered. A number without consent gets the
  status `no_consent` (or `texting_off` when its texting is off): nothing
  is sent, recorded or logged, and it isn't a failure. A failed lookup
  sends nothing and counts as a failure. Opting in later sends no welcome
  by itself; Kyle sends it with Resend welcome text on the client record,
  which shows each number's consent status. Only the welcome text has this
  check. Kyle's replies and Done notices don't, so keep it out of
  `sendText`.
- `sms_consents` and `contact_phone_welcome_texts` are service-role only,
  like `inbound_texts`.
- Nothing is texted unless `SMS_GATEWAY_MODE=live`; it defaults to
  `disabled`, which only logs.

### Client texts and who sends them

Every text a client can get is a constant in `src/lib/ticketDesk/desk.ts`
and starts with the brand, because carriers compare the campaign's sample
messages with what is sent (`textOptOut.test.ts` pins the copy). Change a
constant only together with the Twilio campaign samples and, for the three
keyword replies, the Advanced Opt-Out settings. Dropping a message type
needs no re-registration: the campaign's samples may still list the
retired New-Ticket acknowledgement (`TEXT_ACKNOWLEDGEMENT`, "Got it — I'll
follow up shortly"), and sending fewer kinds of text than registered is
fine.

| Text | Constant | Sent by |
| --- | --- | --- |
| Welcome (Client setup) | `WELCOME_TEXT` | the desk |
| Done notice on a Text Ticket | `doneText(number)` | the desk |
| Kyle's replies (Inbox quick replies, replies on a Ticket the client texted into, Try again) | his own words | the desk |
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
- Opt-In: `start, unstop`, message `TEXT_START_REPLY`. Removing `yes` is
  recommended (see below).
- Help: `help, info`, message `TEXT_HELP_REPLY`.

Twilio still posts these texts to the webhook, so the desk records them.
Keep the keyword lists in step with `carrierKeyword`, except for `yes`.

Remove `yes` from the Opt-In keywords. Twilio lets you remove it, unlike
`start` and `unstop`, and `/terms`, `/privacy` and the STOP confirmation
tell clients to reply START. In the Twilio Console, open the Messaging
Service's **Opt-Out** tab, edit **Standard Opt-Out Keywords**, delete `yes`
under **Opt-In** so only `start, unstop` remain, and save. Until then, a
client who answers "Yes" still gets Twilio's "You're resubscribed" reply
(`TEXT_START_REPLY`), even though the desk delivers that "Yes" to Kyle, and
an opted-out number that texts "Yes" is opted back in. Keep Advanced
Opt-Out on: without it Twilio sends no `OptOutType` and its default
handling treats YES as an opt-in.
