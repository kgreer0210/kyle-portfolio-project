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
  projects (milestones, tasks, client requests), support tickets, organization
  notes, billing metadata,
  and passkey management.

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
- `src/lib/` — auth, Supabase clients, CRM logic, projects, AI, and external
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
  desk should use this function and these rows instead of a separate
  opt-out table.
- Deploy order: apply `supabase/migrations/20261202160000_sms_consents.sql`
  to the target database **before** deploying the `/sms` form. Without the
  table every `/sms` submission returns the generic error and stores
  nothing. Kyle applies it; agents never apply migrations to production.
- Sentry must never see `/sms` form data. `src/lib/sentryScrub.ts` is wired
  in `sentry.server.config.ts` (httpIntegration `ignoreRequestBody`,
  `beforeSend`, `beforeSendSpan`) and `sentry.edge.config.ts` (`beforeSend`,
  `beforeSendSpan`): the request body is never read, and error events and
  spans for `/api/sms-consent` and the `/sms` page lose the body, cookies,
  headers, query, and client IP. Keep those hooks if you change the Sentry configs. The route
  catches everything it throws and logs only the error name, so nothing
  reaches `onRequestError` with submitted data in its message.
- Database tests: `supabase/tests/run-sms-consents-tests.sh` (Docker; use
  `sg docker -c '...'` if needed) starts a throwaway Postgres 16 with stub
  Supabase roles, applies the migration, and runs
  `supabase/tests/sms_consents.test.sql`. Run it after changing the
  migration. Never point it at a real project.

### Projects (replaces onboarding)

There is no client questionnaire. An admin creates a client and project (from
a SOW or by hand) with milestones, tasks, and "needs from client" requests. The
portal home summarizes client-visible progress, outstanding requests, and
recent updates. `/portal/projects/[projectId]` shows the milestone roadmap,
client-visible tasks, requests, updates, and project support in separate tabs.

- Pure logic: `src/lib/projects.ts` (progress, milestone state, request
  actions), `src/lib/projectDraft.ts` (draft schema and row building),
  `src/lib/projectItems.ts` (admin item edits), `src/lib/projectCreate.ts`
  (create with compensating rollback).
- Clients have SELECT-only RLS on project tables; hidden tasks are filtered by
  RLS. Every client write goes through `/api/crm/projects/requests/[id]`,
  which checks membership and uses the service role. Uploads and "help me"
  reuse one `Materials: …` ticket per request.
- `project_sow` is admin-only (source file, extraction, out-of-scope notes).
  Never expose it to clients.
- Legacy onboarding is retired. `client_onboardings` and
  `onboarding_step_responses` are read-only history shown at
  `/admin/clients/[id]/onboarding`; keep `onboardingSteps` and
  `formatFieldValue` in `src/lib/crm.ts` for that page.

### Tickets and AI triage

New client tickets are triaged after creation. AI may add an internal-only
analysis note, raise priority, infer category, and enrich the admin email. A
triage failure must not block ticket creation. Never return internal notes to a
client. The editable rubric is `src/data/knowledge/ticket-triage.md`.

### Authentication and passkeys

Supabase Auth supplies sessions and role profiles. WebAuthn routes live under
`src/app/api/auth/passkey/`; registration and management are exposed in portal
and admin security settings. Keep service-role credentials server-only. Do not
log secrets, challenges, magic links, or full authentication assertions.

## Database work

Use a new timestamped file in `supabase/migrations/` for schema changes. Do not
rewrite an applied migration. Preserve RLS and grants, and consider both admin
and organization-member access for CRM tables.

## Client workspace

`PortalNavigation` links Home, Projects, Support, and Settings. The project
index includes completed projects. New tickets are created at
`/portal/tickets/new`; `/portal/tickets` is searchable support history with open
and all views. Replies stay below the conversation. Keep portal surface styling
scoped under `.client-workspace` / `.client-panel`, and reuse request/assistant
components instead of introducing new write paths. All project reads must use
the signed-in client's RLS-scoped connection; never expose SOW, internal tasks,
or admin notes in client tab content.

## Admin workspace

Admin navigation lives in `AdminNavigation`; the authenticated layout provides
its persistent sidebar and compact header. `/admin/projects` lists projects
across clients. Client profiles and project work use `WorkspaceTabs`, which
supports keyboard navigation and retains mounted form state when changing tabs.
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
for UI work. Pay particular attention to project request actions, authorization,
and client visibility when those areas change. Report any check that could not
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
- `RETELL_API_KEY`
- `DISCORD_WEBHOOK_URL`
- `CRON_SECRET`
- `WEBAUTHN_CHALLENGE_SECRET`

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
- Sentry is not configured through environment variables.

There is no `typecheck` script. CI and cloud agents typecheck with
`npx tsc --noEmit`.

```bash
npm run lint
npx tsc --noEmit
npm test
npm run build
```
