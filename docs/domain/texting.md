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
  reach a conversation or a Ticket; see "Texting opt-out" below.
- A saved client's text is written in one transaction,
  `desk_receive_client_text` (the store's `receiveClientTextIntake`), under
  the number's advisory lock and the per-client intake lock
  `'text_intake:' || organization_id`. It claims the `MessageSid` in
  `inbound_texts` (service-role only), saves the text to the client's
  conversation (`text_conversations`, `text_conversation_messages`), and
  decides where it goes:
  - `joined`: the client has an Open or Waiting-on-client Ticket, so the
    text joins the most recently active one as a Ticket message (Waiting
    reopens to Open).
  - `pending`: otherwise it is a Pending text in the client's current
    Pending group (`pending_group_id`: the group of the client's latest
    still-pending text, or a new one), for Kyle to handle in the Inbox
    (see "Inbox" below). No Ticket, triage or Notion task.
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
- Kyle's public replies on a Text Ticket (admin Ticket page or email) go
  to the number that last texted about it, as an SMS from the Business
  number, instead of a client email. The number must still be saved to the
  Ticket's client with texting on; a former contact, a number now saved to
  another client, an opted-out number, or any send failure gets the client
  email instead. The Done notice does the same (`doneText`). A failed
  lookup of the number or its owner counts as not sent: the client is
  emailed, never skipped. A texted reply is also saved in the client's
  conversation with its `MessageSid` (`desk_record_ticket_reply_text`), so
  it shows in the Inbox with its delivery status; a reply that went by
  email instead is saved there as `email_fallback` ("Sent by email
  instead").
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
  (`answers_pending_ids`), so a text assigned from Unmatched while it
  sends stays pending. A send stopped before Twilio (a failed re-check) is
  "Not sent". A text Twilio took is reported sent even if recording it
  fails (the record is tried twice); the row then has no MessageSid and
  reads "Status unknown". Outbound texts record the configured Business
  number as `from_number`.
- `dismiss` → `dismissPendingTexts`: No reply needed archives the client's
  current Pending group silently. Safe to repeat.
- `convert` → `convertPendingTexts`: Convert to Ticket opens a Text Ticket
  (editable title, `textTicketTitle` by default) from the group's texts
  that are in no Ticket (pending, answered or archived), in one
  transaction (`desk_convert_pending_texts`, under the client's intake
  lock). The Ticket opens at the first text's received time (its opener),
  with the convert as its last activity. No client message and no alert. Triage and the Notion task run
  after the response as a `convert` follow-up (below). The Ticket's
  description is its first text alone, so triage reads every text the
  Convert moved into the Ticket, oldest first (`listConvertedTexts`), on
  the first run and on any resume. Texts that joined or were added later
  and Kyle's replies are left out. If those texts can't be read, triage
  counts as failed and is run again.
- `attach` → `attachPendingTexts`: Add to Ticket moves the same texts into
  one of that client's Tickets (`desk_attach_pending_texts`). A
  Waiting-on-client or Done Ticket reopens to Open, and a Done one's Notion
  task goes back to To do, as a client message does. No alert or client
  message.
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
Relay alerts and the auto-answer set no callback.

Follow-ups (`ticket_follow_ups`): the steps a new Ticket still owes after
its transaction (triage, the Notion task, for a Portal Ticket Kyle's Relay
alert, and for an older assignment the
welcome text). A Convert makes a `convert` one. Every Ticket on another
Channel gets a `new_ticket` one from an AFTER INSERT trigger
(`tickets_record_follow_up`), in the same transaction as the Ticket. The
trigger is security definer with a fixed `search_path`, so a member's
direct insert records one too while `ticket_follow_ups` stays service-role
only. Tickets from before that trigger have none. The desk claims it after
the response; if the claim fails, the daily cron runs it. Unmatched assignments no
longer make one, so only assignments from before the Inbox have
`assignment` rows; `split` rows (the retired Relay `#new`) are never
resumed. Follow-ups are claimed with `desk_claim_ticket_follow_up` (a
10-minute lease). Triage's result is saved on the follow-up
(`ticket_follow_ups.triage`) before the Ticket is marked triaged, so a
resume after triage still has the Notion summary. A resume keeps any
priority or category Kyle set on the Ticket meanwhile (see the triage rules
in `docs/domain/tickets.md`). The triage port tells
triage that is off from triage that failed: `null` means off
(`OPENROUTER_API_KEY` is unset), and `"failed"` or a throw means the model
call failed, took longer than 20 seconds or returned unusable output. A
resumed `new_ticket` follow-up reads the client's billing type and the
names of the files the Ticket opened with; if that read fails, triage
counts as failed. The follow-up is marked
done only when triage ran (a failed run or save leaves the Ticket untriaged
and is run again; triage that is off counts as done) and the Relay alert,
the Notion task
and welcome text didn't fail; otherwise it stays open. Each Channel keeps
its behavior on a resume: only a `new_ticket` follow-up on a Channel that
alerts (`sendsRelayAlert`) sends a Relay alert, with the saved triage
flags, and a Logged ticket stays silent. That alert's attempt is recorded
before the send (`kyle_alert_attempted_at`) and settled after it
(`kyle_alerted_at`, in `alertKyleAboutNewTicket`). An alert that
definitely didn't go out has its attempt cleared and is sent by a later
run. An alert counts as gone out only when Twilio or a fallback channel
took it (see "When a Relay alert can't be texted"), so one that reached
Kyle on no channel stays owed, even when no channel is configured. The
Notion task is created regardless. One that may have gone out, including
an attempt a died request left with no outcome, is never sent again. Before
sending, the desk also checks `relay_alerts`: an alert about the Ticket
itself that Twilio took settles the follow-up's alert without another send.
That covers a Portal Ticket the earlier code opened and alerted about
between the migration that added the trigger and the deploy that uses it.
A `pending` row there doesn't count. When a text definitely didn't go out
and the log couldn't record that, the row stays pending while the
follow-up's attempt is cleared, so the alert is still owed. The follow-up's
own attempt mark is what keeps its uncertain sends from going out again.
The cost is that a Relay alert the earlier code left pending in that window
may reach Kyle twice, because a lost alert is worse. A provider error
whose outcome is unknown (`providerOutcomeUncertain` in `rules.ts`: a
timeout, a lost connection, or a 408/500/502/504) counts as possibly done,
never as failed. Converting the same texts again (or assigning such an
older Unmatched text again) resumes the unfinished steps, and the daily
cron (`/api/cron/notion-sync`, `resumeUnfinishedFollowUps`) resumes
`assignment`, `convert` and `new_ticket` follow-ups left unfinished in the
last 7 days, whether or not Notion sync is on.
The cron runs `syncNotionTasks` first and gives the sweep a deadline inside
`maxDuration`, so a slow sweep never delays closing Tickets done in Notion.
The sweep starts no follow-up after 180 of the cron's 300 seconds. One
follow-up takes at most about 70 seconds (20 seconds of triage, then the
Relay alert beside the Notion task and its notice, 20 seconds a call and
5 for each fallback channel), so the last one still finishes and the rest
wait for the next run.
Any route that can run triage must be in `outputFileTracingIncludes` in
`next.config.ts` (it reads `ticket-triage.md`).

## Relay alerts and Kyle's phone (ADR-0003)

Kyle gets no routine Ticket emails: an email or Discord message reaches him
only when a Relay alert can't be texted (below). His personal phone
(`KYLE_PERSONAL_PHONE`) gets Relay alerts only; he replies from the admin. Alerts go out for:

- A client's text to the Business number, joined or Pending:
  `[#12 Acme · Jane Doe] can you swap the hero image?` (the Ticket number
  only when it joined one) with an excerpt of about 80 characters and a
  link on the next line to the Ticket or the client's Inbox conversation
  (`formatClientTextAlert`). A text that joins a Logged ticket still
  alerts, or nobody would see it.
- A new Portal Ticket and a client's portal or email reply, on any Channel
  except Logged: `[#12 Acme] …` with an excerpt of about 80 characters
  and the admin Ticket link on the last line (`formatRelayAlert`). A new
  Ticket's alert is sent after triage and carries its triage flags (`⚠
  likely out of scope`, `⚠ urgent`, `⚠ major work`, `⚠ missing info`) on
  the line before the link; later alerts don't.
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
texted) and finished with Twilio's answer after it (`finishRelayAlert`). An
alert the gateway didn't send (`SMS_GATEWAY_MODE` not `live`) or Twilio
refused is logged for the record; one suppressed because Kyle's phone
opted out is not. Without `KYLE_PERSONAL_PHONE`, no alerts are texted.

A text from `KYLE_PERSONAL_PHONE` to the Business number
(`receiveKylePhoneText`) never reaches a client:

- A carrier keyword (STOP, START, HELP, ...) is handled as from any number
  (consent row; Twilio sends the reply).
- Anything else is claimed by its `MessageSid` in `inbound_texts` (linked to
  nothing) and answered once with `kylePhoneAutoAnswer` (the Inbox link).
  Nothing else is written; a retried webhook finds the claim and sends
  nothing. The answer goes out after the claim, so a failed send is logged,
  never repeated.

The Relay reply path (replying to an alert by text, with plain, `#12`,
`#new` and IGNORE routing) is retired. `relay_replies` and its rows stay as
read-only history, and `desk_split_text`, `desk_post_relay_reply` and
`desk_ignore_unmatched_text_by_relay` stay in the database, uncalled.

### When a Relay alert can't be texted

An alert that definitely wasn't texted goes to Kyle another way
(`sendRelayAlert` in `desk.ts`, adapters in `src/lib/relayFallback.ts`).
That covers a disabled or partly configured gateway, a missing
`KYLE_PERSONAL_PHONE`, Kyle's phone having opted out or texting off, a
failed opt-out check or log write, and a refusal from Twilio. The text
itself still obeys every opt-out rule. An alert that may have gone out on
any channel is never sent again, on that channel or another.

The desk tries email first (`RESEND_API_KEY`), to the addresses in
`CONTACT_EMAIL` and `CRM_ADMIN_EMAILS`, or the business inbox when both are
unset. If email isn't configured or Resend refuses it, the desk tries
Discord (`DISCORD_WEBHOOK_URL`). Each call is limited to 5 seconds. The
adapter holds the recipients, so a fallback never reaches a client. It is
one-way like the text and carries no reply address. This applies to every
Relay alert and to the notice about a Notion task that may not exist.

What a fallback carries (`relayFallbackContent` in `rules.ts`):

- Email carries the alert's own lines and link, with phone numbers
  removed, because `/privacy` excludes mobile numbers from sharing with
  service providers. An Unmatched text's email therefore only says that
  one arrived.
- Discord carries a fixed, generic sentence and the admin link, with no
  names, excerpt or triage flags.
- Neither carries internal notes, the triage summary, or the reason the
  text wasn't sent, which could reveal an opt-out.

An alert that reached Kyle on no channel is retried, including when no
channel is configured. A new Ticket's alert and the Notion notice are
retried only by that Ticket's follow-up. Every other alert has one row per
subject in `relay_alert_deliveries` (service role only), recorded as
`sending` before the send. Only a row marked `owed` is tried again: the
daily cron (`/api/cron/notion-sync`, `retryFailedRelayAlerts`) claims each
one after the Notion sync and before follow-ups, up to 50 a run. It tries
the text and then the fallbacks again. An alert gets at most 5 attempts
(`RELAY_DELIVERY_MAX_ATTEMPTS`) within 7 days and is then left alone. A
row left `sending` by a request that died is never sent again. If the row
can't be recorded, a client message's or text's alert is still tried once,
and a Bank document's waits for its sweep. A request that dies between
saving a message and recording its alert sends none. Apply
`20270102193030_relay_alert_deliveries.sql` before deploying this code.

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
  the number was newly saved (once per number); assigning again re-sends
  one that failed. The page then shows the result with a link to the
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
  with `consent = false`; START (YES, UNSTOP) appends one with
  `consent = true` (`recordTextKeywordConsent` in `production.ts`). HELP
  (INFO) records nothing. "Opted out" is `sms_is_opted_out` (the store's
  `isTextOptedOut`). Keywords are claimed in `inbound_texts` like any text,
  in the same transaction as the consent row (`desk_record_text_keyword`),
  so a retried webhook records once. The keyword lists are in
  `src/lib/ticketDesk/rules.ts` (`carrierKeyword`) and match Twilio's.
- This includes `KYLE_PERSONAL_PHONE`: his STOP stops texted Relay alerts
  until his START, and they go by email or Discord meanwhile.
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
  `WELCOME_TEXT` after the response, once per number
  (`contact_phone_welcome_texts`; removing a number clears it). A welcome
  that wasn't sent (gateway disabled, Twilio error) isn't recorded. Kyle can
  resend it per number on the client record
  (`POST /api/admin/clients/[organizationId]/phones/welcome`).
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
| Kyle's replies (Inbox quick replies, Text Ticket replies, Try again) | his own words | the desk |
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
