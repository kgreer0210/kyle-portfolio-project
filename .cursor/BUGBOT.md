# Bugbot review rules

Review pull requests against this file. Flag real bugs, security issues, and
breaks of documented behavior. Skip nits that CI already catches.

Read `AGENTS.md`, `GLOSSARY.md`, `docs/domain/`, and the ADR for the area
under review before judging a change. Domain docs in `docs/domain/` are the
source of truth for that area. `docs/admin-workspace-redesign.md` and
`docs/client-workspace-redesign.md` are historical (Projects screens removed
in #162); do not treat them as current UI.

Use glossary terms. Do not drift to synonyms the glossary marks as avoid
(for example Request/issue for a Ticket, Onboarding for Client setup,
Testimonial when the source is a Google review).

## Stack, conventions, and names

This is a Next.js 16 App Router app (React 19, TypeScript strict, Tailwind
CSS 4, Motion) deployed at `kygrsolutions.com` on Vercel. npm is the package
manager (`packageManager` `npm@12.2.3`). CI (`.github/workflows/ci.yml`)
runs Node 22, `npx tsc --noEmit`, `npx eslint .`, `npm run build`, and
`npm test` (Vitest). There is no `typecheck` script and no Prettier config.

Also in use: Supabase Auth, Postgres with RLS, and Storage; Resend email;
Twilio SMS; Notion task sync; OpenRouter via the Vercel AI SDK; Cloudflare
Turnstile; Sentry; WebAuthn passkeys (`@simplewebauthn`); Playwright layout
checks in Chromium and WebKit (`npm run test:layout`, not in CI).

Prefer Server Components. Add `"use client"` only for browser APIs, state,
or event handlers. Follow existing API response and auth helpers
(`src/lib/api-auth.ts`, `src/lib/api-response.ts`, `requireApiAdminUser`).
Admin routes validate params and bodies with zod before any query
(`src/lib/adminRouteInput.ts`; row IDs are UUIDs).

`middleware.ts` sends unauthenticated users to `/login`, keeps admins in
`/admin`, and clients in `/portal`. Middleware is not a substitute for
resource-level checks. Route handlers and server helpers must still enforce
authorization.

Public copy lives in `src/data/`. Update data files rather than duplicating
content in components. Reuse Tailwind tokens and classes in
`src/app/globals.css`. Keep portal styles under `.client-workspace` /
`.client-panel` and admin styles under `.admin-workspace` / `.admin-panel`.

### Domain names

From `GLOSSARY.md` and the domain docs:

- Visitor actions: Consult call, Message, Lead, Intent click. A click is
  never a Lead.
- Client work: Client setup, Ticket, Channel (`portal`, `email`, `text`,
  `logged`), Business number, Unmatched text, SMS consent, Ticket state
  (Open, Waiting on client, Done), Relay alert, Inbox, Pending text,
  Pending group, Convert, Logged ticket.
- Payments: ACH authorization, Signed form, Bank document, Revocation date,
  Upload link.
- Surfaces: public marketing site and visitor assistant; client portal
  (`/portal`); admin CRM (`/admin`), including Inbox.

Ticket events go through the ticket desk (`src/lib/ticketDesk/`). Routes
authenticate, validate, and call a desk entry point. Do not add Ticket
state or email rules to a route. Desk tests seed in-memory fakes in
`testing.ts` and assert outcomes, never which port was called.

A text to the Business number never opens a Ticket on arrival. Convert is
the only way a Business-number text opens a Ticket (ADR-0003). Logged
tickets are silent: every client-facing send must check
`messagesClient(channel)`.

Project work lives in Notion (ADR-0001, ADR-0002). Do not reintroduce
project, milestone, task, request, update, or SOW storage.

### High-care and don't-touch areas

Flag any change that weakens these:

- Supabase Secret Key / service role: server-only. Never log secrets,
  challenges, magic links, or full authentication assertions
  (`docs/domain/auth.md`). Never expose service credentials or AI triage
  notes to browser code or client-visible responses.
- Internal notes and AI triage: never return them to a client. Client
  Ticket chat reads only public `ticket_messages` and `ticket_attachments`
  (`loadTicketChat({ audience: "client" })`). Client reads use the
  signed-in client's RLS-scoped connection.
- Bank documents: files live only in the private `bank-documents` bucket
  (10 MB, PDF/JPG/PNG). The bucket has no storage policies; only the
  service role reads or writes it. Clients never see a Bank document, even
  their own. Never put these files in `ticket-attachments` (organization
  members can read that bucket). Never store or log an account or routing
  number, the client's file name, or an Upload link's secret. The database
  keeps only the SHA-256 hash. The secret rides in the URL fragment
  (`/bank-upload#<secret>`). There is no automatic deletion: Robins
  requires two years past each ACH authorization's Revocation date.
  Deleting a file keeps the row (`deleted_at`). Tables and functions:
  `bank_documents`, `bank_upload_links`, `ach_authorizations`,
  `bank_admin_uploads`, and the `bank_*` functions.
- `public.sms_consents`: the one consent and opt-out record. RLS on, no
  policies. `service_role` may `select` and `insert` only. Never update or
  delete rows to change state. Applied migration
  `20261202160000_sms_consents.sql` must never be edited.
- SMS: `/sms` consent box starts unchecked and is never required. Wording
  lives in `src/data/smsConsent.ts`; change it only with a new
  `SMS_CONSENT_VERSION`. Before texting, check `sms_is_opted_out`. Only a
  later START clears STOP. The desk never texts an opted-out number or one
  with `texting_enabled = false`. Every desk text goes through `sendText`
  (or the guarded gateway inside `createTicketDesk`). Nothing is texted
  unless `SMS_GATEWAY_MODE=live`. Client-facing text constants live in
  `src/lib/ticketDesk/desk.ts` and start with the brand.
- Twilio webhooks: `POST /api/twilio/sms` and `POST /api/twilio/status`
  verify `X-Twilio-Signature` against the exact `NEXT_PUBLIC_SITE_URL`
  URL before anything else. Intake is keyed by MessageSid.
- Cron: `/api/cron/notion-sync` and `/api/cron/bank-upload-sweep` require
  `Authorization: Bearer $CRON_SECRET` (`src/lib/cronAuth.ts`). Cron paths
  must answer directly: no middleware redirect, no `next.config` redirect,
  no handler redirect (`src/__tests__/cronNoRedirect.test.ts`).
- Sentry: one central scrubber, `src/lib/sentryScrub.ts`, spread into
  server, edge, and client configs. Never patch a single route. Sentry
  must never see a phone number, cookie, shared text, request body, query
  string, header, or IP. Do not switch back to the SDK `tunnelRoute`.
- Share target: client text never goes in a URL. Shared text stays in
  short-lived httpOnly cookies; the redirect carries only an opaque
  `?share=` reference.
- Inbox and Unmatched texts are admin-only. No portal page or `"use client"`
  file may query `text_conversations` or `text_conversation_messages`.
- `tickets.number` is assigned only by the database and never changes.
  Never insert or set `number` from code. A column added to `tickets`
  later needs its own `grant update (col)`.
- `retell_calls` is retained on purpose (#163). Do not drop it.
  `relay_replies` and unused Relay functions stay as read-only history.
- `diagnostic-questions.md` keeps its historical filename; the chat loader
  depends on it.
- Legal pages `/privacy`, `/terms`, `/sms` render fully on the server
  through `LegalPage` with no reveal motion.
- Agents never apply migrations or touch production data.

## Safari on macOS and iOS

This site is used on iPhone and Mac. Layout checks run in WebKit. Flag
these when the diff introduces them:

- Date and time inputs, and parsing such as `new Date("YYYY-MM-DD HH:mm")`.
  Safari rejects that space-separated form. Prefer ISO-8601 with `T` and a
  timezone, or parse the parts. The admin Revocation date field is
  `type="date"` and stores `YYYY-MM-DD` in America/New_York
  (`easternDate`). Do not parse those strings with a local `Date`
  constructor that shifts the calendar day.
- `100vh` / `h-screen` on iPhone. `vh` is the tallest viewport (toolbars
  hidden), so panels run under the address bar. Prefer `dvh` / `svh`, with
  `vh` only as a fallback. Existing pattern: chat height is `vh`, then
  `svh`, then `dvh`; panels pair every `vh` max-height with the same
  `dvh` value (`viewportHeights.test.ts`, `chatMobileSafari.test.ts`).
- `backdrop-filter` without `-webkit-backdrop-filter`. Older Safari needs
  the prefix. `globals.css` currently sets unprefixed `backdrop-filter`
  on `.backdrop-blur-sm`.
- Flex `gap` on old iOS. If a layout must work on older iOS Safari, do not
  rely on flex `gap` alone.
- Video autoplay without `muted` and `playsinline`. iOS blocks unmuted
  autoplay and may fullscreen inline video.
- IndexedDB quirks and private mode. Storage can throw or be empty in
  private browsing. The chat widget already treats `sessionStorage` as
  optional and fails silently.
- Regex lookbehind (`(?<=…)`, `(?<!…)`) on older Safari. Browser code
  that must run there should avoid lookbehind. `src/lib/sentryScrub.ts`
  is written with no lookbehind because it runs in Safari.
- ITP, third-party cookies, and third-party storage. Do not depend on
  third-party cookies or cross-site storage for auth, consent, or chat.
  Sessions use first-party Supabase cookies.
- `<input type="file">` and HEIC photos from iPhones. iOS often offers
  HEIC. Bank uploads accept only PDF/JPG/PNG (`BANK_FILE_ACCEPT`); HEIC
  is rejected. Ticket attachments store the browser MIME type. A new
  upload path must handle HEIC (convert, reject with a clear message, or
  accept it on purpose) and must not trust the declared type alone. Bank
  finish checks the file's first bytes.
- Web APIs Safari lacks or ships late (`:has()`, some observers, some
  media APIs). Chat CSS and components must not depend on `:has()`.
  Feature-detect; keep a fallback.
- iOS zooms focused fields under 16px. Chat and Ticket fields stay
  `text-base` or larger. Pad for the home indicator with
  `env(safe-area-inset-bottom)`.

## Tests

Every behavior change needs a test. Flag a behavior change that lands
without a matching test.

`AGENTS.md` requires tests, lint, and a production build for changes that
affect runtime behavior or dependencies, and focused tests when new logic
warrants coverage. Vitest files live under `src/**/*.test.{ts,tsx}`.
Migration changes need the SQL tests in `supabase/tests/`
(`run-ticket-desk-tests.sh` after any migration; never point it at a real
project). Desk tests extend the shared fakes in `testing.ts`.

A docs-only or comment-only change does not need a new test. A copy,
routing, auth, RLS, SMS, bank-document, or desk-rule change does.

## Secrets, production data, and migrations

- No secrets in code, commits, PR text, logs, or client responses.
  `.env.example` lists names with empty values. Secret env vars include
  `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY`, `RESEND_API_KEY`,
  `RESEND_WEBHOOK_SECRET`, `OPENROUTER_API_KEY`, `DISCORD_WEBHOOK_URL`,
  `WEBAUTHN_CHALLENGE_SECRET`, Twilio credentials, `TWILIO_BUSINESS_NUMBER`,
  `KYLE_PERSONAL_PHONE`, `NOTION_API_TOKEN`, `CRON_SECRET`, Turnstile and
  rate-limit secrets, inbound-reply secret, and Google Business Profile
  OAuth secrets. `TWILIO_BUSINESS_NUMBER` and `KYLE_PERSONAL_PHONE` are
  server-only, never `NEXT_PUBLIC_`.
- No writes to production data. Cloud agents use a Supabase dev project.
  Never use the production Secret Key. Never point SQL tests at a real
  project. Local checks never point at production data.
- Schema changes go in a new timestamped file in `supabase/migrations/`.
  Do not rewrite an applied migration.
- This repo has no down-migration files. Reversible here means: add-only
  or otherwise non-destructive when possible; a later migration can undo
  the change; history and retention rows stay (`deleted_at`,
  `sms_consents` append-only, retired tables kept); and the PR does not
  rewrite applied files. Flag drops of retained history, edits to applied
  migrations, and destructive changes with no later undo path.
- Migrations must not weaken RLS or storage privacy. Enable RLS on new
  tables. Grant table privileges explicitly next to the policies. Consider
  both admin and organization-member access. A child-table insert policy
  checks that the parent row belongs to the same organization
  (`20261203120000_ticket_messages_insert_same_org.sql`). The
  `bank-documents` bucket stays private with no storage policies.
  `sms_consents` stays without update/delete grants.

## User-facing copy

Flag copy that breaks these documented rules:

- Marketing and visitor-assistant voice is first person, as Kyle
  ("I built…"). About, IDX, and website-cost pages pin this in tests: no
  "we" / "the team" on those marketing surfaces. Legal pages speak as
  KYGR Solutions LLC and may use "we".
- Never use the word "real-time" (also `real-time` / `realtime`) in
  user-facing copy, project text, or IDX claims. Listings update
  throughout the day, every 15 minutes.
- The legal name is exactly `KYGR Solutions LLC` (`LEGAL_ENTITY_NAME` in
  `src/data/contact.ts`).
- Never imply Google partners with, sponsors, or endorses KYGR Solutions
  LLC (`docs/domain/google-reviews.md`). Google reviews are shown
  verbatim (or as an excerpt of the client's own words). Do not call a
  Google review a testimonial.
- IDX: KYGR is an approved IDX vendor with GAMLS and CGMLS access. Never
  describe KYGR or Kyle as a broker, licensed, or an MLS member. Never
  claim an MLS endorses KYGR or that KYGR is an MLS partner. Never use or
  describe MLS logos. Never imply KYGR or a client owns listing data.
  Never claim sold data, home valuations, or full-MLS coverage. Never
  quote an IDX price.
- The visitor assistant answers first, asks at most one follow-up, never
  quotes a price, and does not invent project facts. Knowledge Markdown
  under `src/data/knowledge/` is a runtime input.
- Home and About body copy uses curly quotes, not straight ones.
- Glossary avoid-words apply to user-facing names of domain concepts.
- SMS consent wording, `/terms` SMS terms, and desk text constants are
  pinned. Changing them without the matching version, campaign samples,
  or Advanced Opt-Out settings is a defect.
- `PHONE_*` is Kyle's call line. Texting uses `SMS_BUSINESS_NUMBER` /
  `SMS_BUSINESS_NUMBER_E164`. Do not swap them.

## Do not flag

Do not flag these. Tooling or taste already covers them:

- ESLint (`eslint-config-next` core-web-vitals and typescript) findings
  that `npm run lint` / `npx eslint .` would report: unused vars, hook
  rules, Next.js image/link rules, and similar.
- TypeScript errors that `npx tsc --noEmit` would report. `strict` is on.
- Formatting: there is no Prettier config. Do not flag quote style,
  trailing commas, import order, wrapping, or semicolon preference unless
  the change hides a real bug.
- Pure style: naming taste, comment tone, "could extract a helper",
  Tailwind class order, file layout preferences.
- Missing Playwright layout runs in CI. Those tests are local only.
- Historical redesign docs describing retired Projects screens.
- The Next.js agent-rules block that `next dev` writes into `CLAUDE.md`.
- Dependabot / weekly dependency PRs, unless the bump itself is unsafe.
