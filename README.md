# KYGR Solutions Portfolio

The production website for [KYGR Solutions](https://kygrsolutions.com). In
addition to the public portfolio and service pages, this repository contains a
Supabase-backed client portal, admin CRM, support tickets,
passkey authentication, and AI-assisted visitor and ticket workflows.

## Stack

- Next.js 16 App Router, React 19, and TypeScript
- Tailwind CSS 4 and Motion
- Supabase Auth and Postgres
- Vercel AI SDK with OpenRouter
- Resend email and Discord notifications
- Sentry monitoring

The repository uses npm as its declared package manager.

## Local development

```bash
npm install
npm run dev
```

Open <http://localhost:3000>. Before submitting changes, run:

```bash
npm test
npm run lint
npm run build
```

Browser layout checks (Playwright, Chromium and WebKit) cover the floating
chat and Back to top buttons against the footer. They run against the
production build from `npm run build` and are not part of `npm test` or CI,
which have no browsers installed:

```bash
npx playwright install chromium webkit   # once per machine
npm run test:layout
```

## Configuration

Create `.env.local` and configure only the integrations needed for the flow you
are developing. Environment files are ignored by Git.

| Area | Variables |
| --- | --- |
| Supabase | `NEXT_PUBLIC_SUPABASE_URL` and a supported publishable key; a service-role or secret key for server-side admin work |
| AI | `OPENROUTER_API_KEY` (ticket triage and reply drafts) |
| Email | `RESEND_API_KEY`, `CONTACT_EMAIL`, `NEXT_PUBLIC_SITE_URL` |
| Notifications | `DISCORD_WEBHOOK_URL` |
| Email replies | `RESEND_WEBHOOK_SECRET`, `INBOUND_REPLY_DOMAIN` (e.g. `reply.kygrsolutions.com`), `INBOUND_REPLY_SECRET`; all optional, and emails stay link-only until set |
| Texting (Business number) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID`, `TWILIO_BUSINESS_NUMBER`, `KYLE_PERSONAL_PHONE`, `SMS_GATEWAY_MODE` (`disabled` by default: logs instead of sending); server-only |
| Chat abuse protection | `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `TURNSTILE_ALLOWED_HOSTNAMES`, `RATE_LIMIT_SECRET`; see [Chat abuse protection](#chat-abuse-protection). The Bank document upload page (`/bank-upload`) uses the same Turnstile and rate-limit settings |
| CRM access | `CRM_ADMIN_EMAILS` |
| Notion sync | `NOTION_API_TOKEN`, `NOTION_TASKS_DATABASE_ID` (optional; sync is off until both are set), `CRON_SECRET` for the `/api/cron/*` routes |
| Passkeys | `WEBAUTHN_RP_ID`, `WEBAUTHN_RP_NAME`, `WEBAUTHN_ORIGIN`, `WEBAUTHN_CHALLENGE_SECRET` |

For local passkey development, use `localhost` as the RP ID and
`http://localhost:3000` as the origin. In production, the RP ID must be the
serving domain without a scheme or port, and the origin must match exactly.

## Database

Supabase migrations live in `supabase/migrations/` and cover the CRM portal,
passkeys, chat persistence, ticket depth, AI triage, projects, ticket scope,
waiting-on-client automation, project updates, inbound email replies, chat
contact capture, and chat rate limits. Apply pending
migrations with:

```bash
supabase db push
```

Some unapplied migrations are dated before the already-applied
`20261202160000_sms_consents.sql`, so the next push needs
`supabase db push --include-all` (check `supabase migration list` first).

Do not edit a migration that has already been applied. Add a later migration
for schema changes.

## Deployment

Apply pending migrations to the target database before deploying the code
that needs them. In particular, the `/sms` text-message opt-in form needs
`supabase/migrations/20261202160000_sms_consents.sql` (the `sms_consents`
table and `sms_is_opted_out` function). Apply it **before** this form
deploys: without it, every `/sms` submission returns an error and nothing is
stored.

Sentry is configured in `sentry.server.config.ts`, `sentry.edge.config.ts`
and `src/instrumentation-client.ts`, all default-deny through
`src/lib/sentryScrub.ts`: no bodies, headers, cookies, query strings or IPs
are collected, and phone numbers and shared texts are scrubbed everywhere, so
they never reach Sentry, as `/privacy` promises. The browser sends events
through our own `/monitoring` route, which forwards only the envelope (no
visitor IP or headers). The no-JavaScript `/sms` form redirects
to a plain `/sms` with a one-time notice cookie, never a `?status=` query.

## Application areas

- Public site: home, about, services, projects, and contact pages
- Visitor assistant: streaming OpenRouter chat with Markdown knowledge in
  `src/data/knowledge/`, Supabase persistence, lead scoring, and email digests
- Client portal: authentication, support tickets, and security
  settings
- Admin CRM: clients, tickets, notes, billing metadata, and
  security settings
- Integrations: contact email, Discord notifications, and Sentry

### Client work

Project work is tracked in Notion, not in this app (see
`docs/adr/0002-personal-phone-is-kyles-inbox.md`). The client portal covers
support tickets and settings. Legacy onboarding answers remain readable at
`/admin/clients/[organizationId]/onboarding`.

### Chat abuse protection

The visitor assistant is protected by Cloudflare Turnstile (managed mode, almost
no visible UI) and Supabase-backed rate limits. Neither needs a new vendor
beyond Cloudflare's free Turnstile widget.

| Variable | Where | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | public; handed to the browser by the server layout only when the other two server values are set | Turnstile widget site key |
| `TURNSTILE_SECRET_KEY` | server only | Turnstile `siteverify` secret |
| `TURNSTILE_ALLOWED_HOSTNAMES` | server only | Comma-separated **exact** hostnames the widget may be solved on |
| `RATE_LIMIT_SECRET` | server only | Random secret (for example `openssl rand -hex 32`) that keys the HMAC of client IPs. Not a Supabase key. |

**Turnstile**

- The first message of a conversation needs a Turnstile token (action `chat`).
  The server verifies it with Cloudflare, checks `success`, the action, and an
  exact hostname match, then stores the pass on the conversation row. Later
  turns reuse that server-side record; a client flag is never trusted. Tokens
  are single use, so a replayed token is rejected with a friendly "send it
  again" message.
- Turnstile runs only when the site key, the secret, **and** a non-empty
  hostname list are all set. If any is missing, verification is bypassed and
  the server logs a `[chat-abuse][DIAGNOSTIC][NOT PRODUCTION SAFE]` warning
  (once per instance). Visitors never see an error, and rate limits still apply.
  This is the state of any environment where the variables are not set.
- Keys set, but the script is blocked, errors, or times out in the browser:
  the widget sends nothing, keeps the visitor's message, and shows a clear
  "Try the security check again" button next to the normal ways to reach me
  (the direct phone line and the contact form). The server never accepts a
  first message without a verified token, so blocking the script is not a
  bypass. If Cloudflare itself is unreachable or rejects our secret, the server
  answers 503 `turnstile_unavailable` with the same retry-plus-contact state
  (a rejected secret also logs an error naming `TURNSTILE_SECRET_KEY`). This
  fails closed on purpose; contact options stay available throughout.
  Rejected tokens (replayed, expired, wrong action or hostname) are refused with
  a friendly "send it again" message and the widget requests a fresh token.
- The browser only gets the site key when the server will actually verify. The
  root layout (a server component) reads the three server-side values and passes
  the site key to the chat widget only if the site key, secret, **and**
  hostnames are all set. With any of them missing, the widget loads no script,
  waits for no token, and shows no retry state, matching the server's bypass.
  No secret ever reaches the browser. The layout reads the values at build time,
  so redeploy after adding or changing any of the three.

**Vercel setup (names only; nothing is configured by the repo)**

Add all four variables in Vercel for **Production** (none exist there today). Create the Turnstile widget
in Cloudflare in Managed mode with hostnames for every production frontend, at
minimum `kygrsolutions.com`, plus `www.kygrsolutions.com` if `www` serves the
site rather than redirecting. Set `TURNSTILE_ALLOWED_HOSTNAMES` to the same
list. Do not use wildcards for Vercel hosts.

Preview deployments get a new hostname per deployment, so they cannot be listed
exactly. Either leave the three Turnstile variables unset in **Preview** (the
chat then bypasses Turnstile with the diagnostic log and keeps rate limits), or
give the branch a stable alias domain, register that one hostname on the widget,
and set it in `TURNSTILE_ALLOWED_HOSTNAMES` for Preview. Set `RATE_LIMIT_SECRET`
in Preview as well if previews should share the database limiter; use a
different value from Production.

**Rate limits** (fixed windows, in `CHAT_RATE_LIMITS` in `src/lib/rateLimit.ts`)

| Bucket | Limit |
| --- | --- |
| Per IP | 15 per minute, 100 per hour |
| Per conversation (validated UUID, lower-cased) | 6 per minute, 40 per hour |
| New conversations per IP | 10 per hour |

The limit store reuses the existing server-side Supabase Secret Key through the
normal client in `src/lib/supabase/env.ts` (`SUPABASE_SERVICE_ROLE_KEY`, then
`SUPABASE_SECRET_KEY`); no new Supabase variable is needed. `RATE_LIMIT_SECRET`
is a separate HMAC secret, not a Supabase key. Counters are keyed by an HMAC of the server-derived IP (Vercel's
`x-vercel-forwarded-for`; IPv6 is collapsed to its /64 for the bucket only, while Cloudflare's `remoteip` gets the exact address) and of the
conversation id; raw IPs are never stored. Limits run before the model is
called and before any message is stored. If the database limiter errors (or the
migration is missing), the route logs and falls back to a per-instance
in-memory limiter, so protection degrades but chat stays up. If
`RATE_LIMIT_SECRET` is unset, only the in-memory limiter runs, with a diagnostic
log. Counter rows older than two days are pruned opportunistically by the same
database function.

### Chat contact capture

After a substantive exchange the assistant may ask once for an email or phone
number; it never gates an answer. Emails and common US phone formats are parsed
from every visitor message (conservatively, so dates, amounts, and IDs are
ignored) and saved on the conversation immediately as `visitor_email` and
`visitor_phone` (E.164). A captured value is only replaced by an explicit
correction. Both appear in the end-of-chat digest. The system
prompt we generate carries only "contact on file: email/phone/none" flags, never a
stored value, and logs and client responses never include contact details.

**Privacy boundary:** the visitor's own messages are still sent to the model
provider (OpenRouter) as part of the conversation, exactly as before this
change, so an email or phone number a visitor types in chat reaches OpenRouter.
The transcript is deliberately not redacted, because that would degrade the
chat. This change adds no new exposure: no contact metadata in prompts, logs, or
client responses.

Storage failures are never silent. If the conversation state cannot be read, or
the conversation row or user message cannot be written, `/api/chat` answers 503
JSON (`storage_unavailable`, a friendly "try again" message with no request
content) **before** the model runs, and the widget puts the message back so the
visitor can resend. Proceeding on an unknown state would have skipped writes
that restore a stored email, phone, or Turnstile pass. The same applies to
`/api/chat/end`: a failed read or claim answers 503 and leaves the conversation
active so a later call or the daily sweep can still finalize it and send the
digest. Storage errors are
logged by operation and database code only, never the message, details, or
payload. Because writes now fail visibly, **apply the migrations before
deploying** (a missing `visitor_phone` or `turnstile_state` column fails the
write for a message that carries a phone or a Turnstile pass).

When the model fails after a message is stored, `/api/chat` answers 502 JSON
(`model_unavailable`). The widget keeps the message on screen and offers a
retry that asks only for the reply, so the message is not stored twice.

### Chat digest delivery

Leaving the page ends the chat conversation, and an ended conversation
accepts no more messages. If the visitor comes back and keeps typing, the
widget continues in a new linked conversation, which passes Turnstile and the
new-conversation rate limit again and keeps the contact details already
captured.

`/api/cron/lead-delivery` also ends conversations that have been idle for an
hour and retries digests that failed, up to five attempts. Because that cron
is daily, such a digest can arrive up to a day late. Apply
`20270102195100_chat_digest_deliveries.sql` before deploying; without it
`/api/chat/end` answers 503 and the sweep fails. Conversations created before
that migration are never swept. An email left in the widget's form after
the conversation ended is saved once, if none was captured, and the digest
is sent again with it.

### Contact form delivery

`/api/contact` stores the Message in `contact_leads`, queues a row in
`contact_lead_deliveries`, and answers the visitor. AI qualification (limited
to 15 seconds) and the email and Discord notifications (10 seconds each) then
run in the background through `src/lib/contactLeadDelivery.ts`. The form asks
`/api/contact/tier` for the result for about 20 seconds and offers a Consult
call when the tier is high. A network error, a server error, or a 408 or 429
response counts as one of those attempts and polling continues; other error
responses, a new submission, or unmounting the form stop it.

Each channel keeps its own state: `pending`, `sent`, `failed`, or
`not_configured`. A channel that was not configured on the first attempt is
never retried. `/api/cron/lead-delivery` (`CRON_SECRET`) retries failed and
unfinished deliveries, skips channels that already succeeded, and gives up
after five attempts, leaving the row `exhausted`. The schedule in
`vercel.json` is daily because Vercel Hobby allows only daily crons, so a
retry can take up to a day. On Pro, or with another scheduler that sends the
same bearer secret, it can run more often.

If the Message or its delivery row cannot be stored, the route delivers
before answering and returns an error when neither channel succeeded. Apply
`20270102195000_contact_lead_deliveries.sql` before deploying; until then
every submission takes that inline path. Leads stored before the migration
have no delivery row and are never sent again.

### Passkeys

Passkey registration and management are available from both portal and admin
security settings, and passkey sign-in is available on the login page. A
deployment needs both passkey migrations and the WebAuthn variables above.

## Project map

```text
src/app/                 App Router pages and API routes
src/components/          Public-site and CRM components
src/data/                Portfolio and AI knowledge content
src/lib/                 Auth, Supabase, CRM, projects, AI, and integrations
src/types/               Shared TypeScript types
supabase/migrations/     Ordered database migrations
public/                  Images and project screenshots
```

Development conventions and the current architecture notes are maintained in
`AGENTS.md`.
