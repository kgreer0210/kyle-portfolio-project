_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for the visitor assistant._

## Visitor assistant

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
  `turnstile_failed`, `turnstile_unavailable`, `storage_unavailable`, `rate_limited`, `conversation_ended`, `invalid_request`) that the widget uses to
  restore the message for a retry.

`diagnostic-questions.md` keeps its historical filename but now contains the
visitor-intent response guide. Do not rename it without updating the loader.

`sendChatDigestEmail` in `src/lib/notifications.ts` never throws. It gives up
after 10 seconds and returns `sent`, `not_configured`, or `failed` with a
content-free error code, which it also logs. It accepts an optional Resend
`idempotencyKey`; a retry under the same key must send the same content.

An ended conversation takes no more messages. `/api/chat` answers 409
`conversation_ended` after the rate limits and before Turnstile, and a
database trigger refuses a message when the conversation ends between that
check and the write. A reply that finishes after the end is not stored.
Widgets loaded before this change get the same refusal as
`storage_unavailable`, which makes them keep the visitor's message.

The widget keeps its conversation id across a reload or a return from the
back-forward cache. When the server says that conversation ended, the widget
starts a new one, gets a fresh Turnstile token, and resends the message once,
keeping the earlier messages on screen. If that fails, the message goes back
in the composer. The new conversation is linked to the old one
(`continued_from`), inherits its contact details on the server, and its
digest includes the earlier messages.

`src/lib/chatDigestDelivery.ts` ends a conversation and queues its digest in
one transaction, then builds the digest from what was stored. A failed claim
answers 503. Scoring is limited to 20 seconds and saved before the first
send, so retries repeat the same email under `chat-digest/<id>`. The
`chatDigests` sweep in `/api/cron/lead-delivery` retries failed digests up to
five attempts and ends conversations idle for an hour. It skips conversations
created before `20270102195100_chat_digest_deliveries.sql`.

A visitor may leave an email in the widget's form after the sweep ended the
conversation. When `/api/chat/end` then receives it, `add_late_chat_email`
saves it and the digest goes out again under
`chat-digest/<id>/late-email`. That happens at most once per conversation,
within seven days of its end, and only when the conversation had a tracked
digest and no email. The answer is the same whether or not it was saved.

The three streaming AI routes (`/api/chat`, the ticket assistant and the
reply draft) answer through `modelTextStreamResponse` in
`src/lib/modelTextStream.ts`. It waits for the model's first text before it
commits to a 200, and logs only the operation, error class, status and code,
because the SDK's errors carry the prompt. A failure after text has started
breaks the stream once `onFinish` has run. The UI reads these streams with
`readTextStream`, which treats an empty or broken stream as an error.

When the model fails before replying, `/api/chat` answers 502
`model_unavailable`. Unlike the other codes, this one means the visitor's
message is already stored. The widget keeps that message in the transcript
and offers to try again. The retry sends `retry: true`, and the route skips
storing the message when it matches the conversation's latest user message.
If the conversation ended in the meantime, the retry goes through the usual
recovery and stores the message in the new conversation.
