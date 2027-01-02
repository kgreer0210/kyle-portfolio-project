_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for the legal pages and SMS consent (A2P 10DLC)._

## Legal pages and SMS consent (A2P 10DLC)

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
- The same central scrubber also keeps email addresses and webhook secrets
  out of Sentry. It redacts email addresses in every string it scrubs,
  including the `%40` form inside a URL path, by scanning outward from each
  `@`. It leaves alone values that only resemble an address: the key in a
  URL's authority such as the Sentry DSN, package versions (`next@16.5.3`)
  and image names (`logo@2x.png`). The DSN in the envelope header is never
  scrubbed. Everything after `/api/webhooks/` (or `/api/v10/webhooks/`) in a
  URL or path is redacted, because the Discord webhook token lives there.
  A console breadcrumb loses its `data.arguments`, and its message keeps only
  the leading string, since later arguments are often raw errors; a console
  call that doesn't start with a string is recorded as `[Filtered]`.
  `src/lib/__tests__/sentryScrubSecrets.test.ts` checks these rules.
- Anyone can post to `/monitoring`, so the scrubber's cost is bounded. Every
  pattern in `src/lib/sentryScrub.ts` must run in linear or bounded time and
  use no regex lookbehind, because the same file runs in Safari. Query
  strings are stripped with a single scan. `scrubText` cuts any string longer
  than 16,384 characters (`MAX_SCRUBBED_LENGTH`). It redacts 512 characters
  past that point and drops them, so a phone number cut at the edge is never
  kept in part; raise that margin for a new rule that needs the full length
  of a longer value. `src/lib/__tests__/sentryScrubBounds.test.ts` checks
  this. Before reading the body, the route applies a per-IP limit of 300
  envelopes a minute under its own `sentry-tunnel-ip` key
  (`src/lib/sentryTunnelRateLimit.ts`) and answers 429 with `Retry-After`
  past it. That limit uses the in-memory limiter from `src/lib/rateLimit.ts`
  on each instance and never the database: every page view sends envelopes,
  so a database write for each would load Supabase, store a hashed IP for
  every visitor, and delay error reports when Supabase is slow.
- Database tests: `supabase/tests/run-sms-consents-tests.sh` (Docker; use
  `sg docker -c '...'` if needed) starts a throwaway Postgres 16 with stub
  Supabase roles, applies the migration, and runs
  `supabase/tests/sms_consents.test.sql`. Run it after changing the
  migration. Never point it at a real project.
