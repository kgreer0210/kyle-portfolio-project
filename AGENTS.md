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
  support tickets, a text Inbox, organization notes, billing metadata, and passkey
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

## Hard rules

These rules are copied word for word from the area docs. The full text
lives in `docs/domain/`.

Supabase Secret Key (`docs/domain/auth.md`):

- Keep the Supabase Secret Key server-only. Do not log secrets, challenges,
  magic links, or full authentication assertions.

Internal notes (`docs/domain/tickets.md`):

- Never return internal notes to a client.

Bank documents (`docs/domain/bank-documents.md`):

- Bank documents live only in the private `bank-documents` bucket; never
  store or log an account or routing number, the client's file name, or an
  Upload link's secret.
- There is no automatic deletion: Robins requires two years past each
  ACH authorization's Revocation date.

SMS consent and opt-out (A2P 10DLC; `docs/domain/a2p-consent.md` and
`docs/domain/texting.md`):

- The `/sms` consent box starts unchecked and is never required.
- Its wording lives in `src/data/smsConsent.ts`; change it only with a new
  `SMS_CONSENT_VERSION`.
- `public.sms_consents` is the one consent and opt-out record (Kyle's
  decision, Dec 2 2026).
- Never update or delete rows to change state.
- The route doesn't look up STOP status; before texting a number, check
  `sms_is_opted_out` (a checked form never clears a STOP).
- Once a number texts STOP, only a later START clears it; a checked web form
  never does (it opts a number in only when there is no outstanding STOP),
  and an unchecked form never changes anything.
- The desk never texts an opted-out number, or one saved with texting off
  (`texting_enabled = false`, status `texting_off`): replies, Done notices,
  the welcome text, and any future text.
- Every desk text goes through `sendText` (or the guarded gateway inside
  `createTicketDesk`); never call the raw SMS gateway from new desk code.
- Nothing is texted unless `SMS_GATEWAY_MODE=live`; it defaults to
  `disabled`, which only logs.
- Every text a client can get is a constant in `src/lib/ticketDesk/desk.ts`
  and starts with the brand, because carriers compare the campaign's sample
  messages with what is sent (`textOptOut.test.ts` pins the copy). Change a
  constant only together with the Twilio campaign samples and, for the three
  keyword replies, the Advanced Opt-Out settings.

## Domain behavior to preserve

Read the doc for the area you change before changing it. Each one holds the behavior and rules to preserve.

- Visitor assistant: docs/domain/visitor-assistant.md
- Google reviews on the homepage: docs/domain/google-reviews.md
- Legal pages and SMS consent (A2P 10DLC): docs/domain/a2p-consent.md
- Client setup and legacy onboarding: docs/domain/client-setup.md
- Tickets, AI triage, logged tickets, Notion sync, logging: docs/domain/tickets.md
- Client texts, Inbox, Relay alerts, unmatched texts, opt-out and welcome text (ADR-0003): docs/domain/texting.md
- Authentication and passkeys: docs/domain/auth.md
- ACH authorizations, Bank documents and Upload links: docs/domain/bank-documents.md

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
two texts from one client opening Tickets at once), then
`bank_documents.test.sql` (the ACH authorization and Bank document tables, bucket and functions). Run it after changing
a migration. `run-sms-consents-tests.sh` runs only the `sms_consents` tests.
Never point it at a real project.

`retell_calls` is deliberately retained (#163): the Retell voice agent is
retired, but that table was never created by a migration in this repo, so
none drops it.

### Deploying the Inbox (spec #184)

Kyle does these before deploying the Inbox code; agents never apply
migrations or touch production data.

1. Run this read-only check against production:

   ```sql
   select kind, count(*) as open_rows, min(created_at) as oldest
   from public.ticket_follow_ups
   where done_at is null
   group by kind;
   ```

   `split` must be 0: the new code never resumes a `split` follow-up (the
   retired Relay `#new`), so an open one would leave its Ticket's triage,
   Notion task or Kyle's reply undone. If any remain, finish them first:
   the current deploy's daily cron resumes those under 7 days old; check
   older ones' Tickets by hand. Open `assignment` rows are fine: the new
   sweep still resumes them (and `convert` rows can't exist yet).
2. Apply the eight add-only migrations, in order:
   `20261204120000_inbox_text_conversations.sql`,
   `20261204140000_inbox_quick_replies.sql`,
   `20261204150000_unmatched_assignment_pending.sql`,
   `20261204160000_inbox_convert_and_attach.sql`,
   `20261204170000_text_delivery_status.sql`,
   `20261204190000_inbox_review_fixes.sql`,
   `20261204200000_council_round1_fixes.sql`,
   `20261204210000_council_round2_fixes.sql`. The new code calls their
   functions on every client text, so without them every client text
   fails with a 500. Run `supabase migration list` first (see
   `--include-all` above).
3. Deploy. The delivery status callback needs no Twilio console setup:
   each outbound reply sets its own `StatusCallback` to
   `${NEXT_PUBLIC_SITE_URL}/api/twilio/status`, and the route verifies the
   signature against that exact URL, so `NEXT_PUBLIC_SITE_URL` must be the
   public origin Twilio can reach. The inbound webhook on
   `/api/twilio/sms` is unchanged.
4. Nothing changes in the A2P 10DLC campaign: see "Client texts and who
   sends them" in `docs/domain/texting.md` for the retired acknowledgement in its samples.

## Client workspace

`PortalNavigation` links Home, Support, and Settings. The portal home shows
recent support only. New tickets are created at `/portal/tickets/new`;
`/portal/tickets` is searchable support history with open and all views.
A Ticket page is the shared chat view in client mode (`ClientTicketChat`):
the client's messages on the right, Kyle's on the left, one reply box with
attachments below, posting through the reply route to `recordClientReply`.
Its timeline is built on the server by `loadTicketChat({ audience: "client"
})`, which reads only public `ticket_messages` and `ticket_attachments`,
never the text conversation tables, `inbound_texts` or emails
(`ticketChatData.test.ts`, `ClientTicketChat.test.tsx`). Keep portal surface styling scoped under
`.client-workspace` / `.client-panel`, and reuse the ticket and assistant
components instead of introducing new write paths. Client reads must use the
signed-in client's RLS-scoped connection; never expose internal notes or AI
triage output to clients.

## Admin workspace

Admin navigation lives in `AdminNavigation`; the authenticated layout provides
its persistent sidebar and compact header, and links Inbox (with the
Pending text count; see "Inbox" in `docs/domain/texting.md`), Overview, Tickets, Clients, and
Settings. Client profiles use `WorkspaceTabs`, which supports
keyboard navigation and retains mounted form state when changing tabs;
`?tab=<id>` opens a tab first (the Bank documents Relay alert links to
`?tab=bank-documents`). New
clients are created contact-only at `/admin/clients/new`.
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
shared portal forms must retain their client behavior. The admin Ticket
page is the shared chat view in admin mode (`TicketChat`, timeline from
`ticketChatTimeline` in `src/lib/ticketChat.ts` via `loadTicketChat({
audience: "admin" })`): internal notes as amber "Only you see this" cards,
one collapsed triage card where the Ticket opened, delivery status and Try
again on texted replies, and a composer whose Text client / Internal note
switch resets after each send. Its send button names the destination
(`ticketReplyDestination`: "Text (478) …-1234", "Email client", or "Save
reply" on a Logged ticket); it says "Email client" when the number that
last texted is opted out, checked on the server with the service role
(the desk checks again when it sends). Ticket details sit in a sheet on narrow screens
and a right column on wide ones.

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

Agents use a Supabase **dev** project. Never use the production Secret Key
(the Supabase server-side key). `.env.example` lists variable names with empty values. Put secret values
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
- `GOOGLE_GBP_CLIENT_ID`, `GOOGLE_GBP_CLIENT_SECRET`,
  `GOOGLE_GBP_REFRESH_TOKEN` (Google Business Profile OAuth, scope
  `business.manage`; server-only, Production only)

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
- Google reviews read the three `GOOGLE_GBP_*` secrets above plus the
  optional non-secret `GOOGLE_GBP_ACCOUNT_ID` and `GOOGLE_GBP_LOCATION_ID` in
  `src/lib/googleReviews.ts`. Without the secrets the homepage shows the static
  reviews in `src/data/testimonials.ts`.
- Sentry is not configured through environment variables.

There is no `typecheck` script. CI and cloud agents typecheck with
`npx tsc --noEmit`.

```bash
npm run lint
npx tsc --noEmit
npm test
npm run build
```
