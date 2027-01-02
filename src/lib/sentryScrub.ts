/**
 * The one place that keeps personal data out of Sentry, on every route.
 *
 * Many routes handle data /privacy promises never reaches a third party
 * other than Twilio: the /sms form and /api/sms-consent (name, mobile
 * number, consent), Twilio's inbound webhook /api/twilio/sms (a client's
 * number and raw text), the Android share target, the quick-add page and
 * its posts (a shared client text, also in the `kygr_share_*` handoff
 * cookies and behind `?share=`), and the admin client routes that save,
 * replace or re-welcome mobile numbers (`/api/admin/clients`,
 * `/api/admin/clients/[organizationId]/phones`, `.../phones/welcome`).
 * Rather than list those routes, everything here is default-deny and
 * applies to every event on every route:
 *
 * 1. `SENTRY_DATA_COLLECTION`: the SDK never collects request or response
 *    bodies, headers, cookies, query strings, user info (including IPs;
 *    in the browser it also tells Sentry not to infer the IP), stack frame
 *    variables, database query data, queue arguments, or AI/MCP content.
 *    The server's httpIntegration is also told never to read a request body
 *    (`ignoreAllRequestBodies`).
 * 2. `scrubEvent` (`beforeSend`) on every error event: the request keeps
 *    only its method and the URL without query or fragment; the user keeps
 *    only `id`; `contexts.nextjs.request_path`/`router_path`, the transaction
 *    name and breadcrumb URLs lose their query; then a generic pass over
 *    every string (message, exception values, breadcrumbs, extra, contexts,
 *    tags) redacts phone numbers (E.164 and US formats), email addresses,
 *    `kygr_share_*` values, the secret segments of Discord webhook paths, and
 *    the query string of anything that looks like a URL or path.
 * 3. `scrubSpan` (`beforeSendSpan`) on every span: request/response header,
 *    cookie, body, query and client address/user attributes are dropped,
 *    URL attributes, name and description lose their query, and the same
 *    generic pass runs over everything else.
 * 4. `scrubBreadcrumb` (`beforeBreadcrumb`) applies the same rules to each
 *    breadcrumb as it is recorded, and drops console arguments.
 * 5. `sentryPrivacyIntegration` scrubs the dynamic sampling context. Its
 *    `transaction` is the segment span's name, frozen before
 *    `beforeSendSpan` runs; it goes into every envelope header, so it would
 *    otherwise carry `?share=` and the like. A DSC the SDK builds itself is
 *    scrubbed as it is created (`createDsc`); one continued from an incoming
 *    `baggage` header is frozen without that hook, so every envelope header's
 *    `trace` is scrubbed again just before it is sent (`beforeEnvelope`),
 *    keeping only the standard DSC keys. The server and edge configs also set
 *    `tracePropagationTargets: []`, so no `baggage` goes to Twilio, Notion or
 *    Resend at all.
 * 6. The browser sends envelopes to our own `/monitoring` route
 *    (src/app/monitoring/route.ts, src/lib/sentryTunnel.ts), which forwards
 *    only the envelope with a fixed Content-Type: never the visitor's IP,
 *    User-Agent, Origin, Referer or any other header. Don't use the SDK's
 *    `tunnelRoute`, which forwards those.
 *
 * Trace lifecycle: @sentry/core 11.21 defaults to `traceLifecycle: 'stream'`
 * (the Client constructor forces it unless 'static'; the Node SDK also reads
 * SENTRY_TRACE_LIFECYCLE). In stream mode there are no transaction events:
 * every span, including the segment span that replaces the transaction, is
 * passed to `beforeSendSpan` after the SDK has added the request data to it
 * (`captureSpan` → `processSegmentSpan`), and `beforeSendTransaction` is
 * ignored with a console warning. `sentryPrivacyOptions` pins 'stream' so an
 * environment variable can't switch to the static lifecycle, where our
 * `beforeSendSpan` would be ignored. `scrubTransactionEvent` covers the
 * static lifecycle's transaction events (request metadata, contexts with the
 * root span's data, breadcrumbs, child spans) and is tested; it is not wired
 * because the SDK would ignore it and warn. If `SENTRY_TRACE_LIFECYCLE` is
 * ever changed to 'static', add it as `beforeSendTransaction` and wrap
 * `scrubSpan` with `Sentry.withStaticSpan`.
 *
 * Pure TypeScript, no Node imports and no regex lookbehind: it also runs in
 * the browser (src/instrumentation-client.ts), including Safari.
 */

const FILTERED = "[Filtered]";

/** Pinned explicitly; see the module comment. */
export const SENTRY_TRACE_LIFECYCLE = "stream" as const;

/** Default-deny data collection (@sentry/core `DataCollection`). */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [] as never[],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

/** For the server httpIntegration's `ignoreRequestBody`: never read any request body. */
export function ignoreAllRequestBodies(): boolean {
  return true;
}

// ---------------------------------------------------------------------------
// String redaction

/**
 * US/NANP numbers with or without +1 and separators, e.g. (478) 555-0123,
 * 478-555-0123, 478.555.0123, 4785550123, +1 478 555 0123, and E.164
 * numbers of 8 to 15 digits. The leading group stands in for a lookbehind:
 * the number must not follow a letter, digit, underscore or `+`, and must not
 * be followed by one, so hex IDs and longer digit runs are left alone.
 */
const PHONE_PATTERN =
  /(^|[^\w+])((?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}|\+\d{8,15})(?!\w)/g;

// Every pattern here must run in linear or bounded time: `/monitoring` runs
// them on strings anyone can post. No unbounded quantifier may rescan the
// same run of characters from each position in it.

const SHARE_COOKIE_PREFIX = "kygr_share_";
// The value is optional so a name without `=` still consumes its whole run;
// requiring it would rescan that run from every `kygr_share_` inside it.
const SHARE_COOKIE_PAIR = /(kygr_share_[A-Za-z0-9_]*)(=[^;,\s&"']*)?/gi;

/** A run of characters one URL or path, with its query, can occupy. */
const URL_TOKEN = /[^\s"'<>]+/g;
const QUERY_MARK = /[?#]/g;
/**
 * The start of a URL or path inside a run: a scheme (any letter, then
 * `://`) or a `/` after `(` or `=`. `[0-9+.-]*` leaves out letters, so each
 * stretch of the run is scanned once.
 */
const URL_START_IN_RUN = /[a-z][0-9+.-]*:\/\/|[(=]\//i;

function redactPhones(value: string): string {
  return value.replace(PHONE_PATTERN, `$1${FILTERED}`);
}

function redactShareCookies(value: string): string {
  return value.replace(SHARE_COOKIE_PAIR, (match, name: string, pair: string | undefined) =>
    pair === undefined ? match : `${name}=${FILTERED}`,
  );
}

/**
 * Cuts a token at the first `?` or `#` that follows a URL (`https://h/x#y`)
 * or a path (`/x?a=1`), or that opens the whole string (`?share=abc`).
 * Each stretch between marks is checked once, so this is linear.
 */
function stripTokenQuery(token: string, offset: number, text: string): string {
  let start = 0;
  QUERY_MARK.lastIndex = 0;
  while (QUERY_MARK.test(token)) {
    const mark = QUERY_MARK.lastIndex - 1;
    if (offset === 0 && mark === 0) return "";
    // A path opens the token after the string start, whitespace or a quote, not `<` or `>`.
    if (start === 0 && token[0] === "/" && text[offset - 1] !== "<" && text[offset - 1] !== ">") {
      return token.slice(0, mark);
    }
    if (URL_START_IN_RUN.test(token.slice(start, mark))) return token.slice(0, mark);
    start = mark + 1;
  }
  return token;
}

/** Drops the query and fragment of every URL or path in free text. */
function stripQuery(value: string): string {
  if (value.indexOf("?") === -1 && value.indexOf("#") === -1) return value;
  return value.replace(URL_TOKEN, stripTokenQuery);
}

/**
 * Discord's webhook path, `/api/webhooks/<id>/<token>` (or `/api/v10/...`).
 * The token is the credential. Matched without the host, because `url.path`
 * and `http.target` hold the path alone.
 */
const SECRET_PATH = /(\/api\/(?:v\d{1,3}\/)?webhooks\/)[^\s"'<>?#]+/gi;

function redactSecretPaths(value: string): string {
  return value.replace(SECRET_PATH, `$1${FILTERED}`);
}

/** `@`, or `%40` inside a URL path. */
const EMAIL_AT = /@|%40/g;
/** File extensions that follow `@` in asset names such as `logo@2x.png`. */
const ASSET_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "ico"]);

function isAsciiLetter(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Letters outside ASCII, roughly: skips punctuation blocks and surrogates (emoji). */
function isOtherLetter(code: number): boolean {
  return (
    code >= 0xc0 &&
    code !== 0xd7 &&
    code !== 0xf7 &&
    !(code >= 0x2000 && code <= 0x2bff) &&
    !(code >= 0x3000 && code <= 0x303f) &&
    !(code >= 0xd800 && code <= 0xdfff) &&
    code < 0xff00
  );
}

function isLetter(code: number): boolean {
  return isAsciiLetter(code) || isOtherLetter(code);
}

function isDomainChar(code: number): boolean {
  return isLetter(code) || isDigit(code) || code === 45; // -
}

function isLocalChar(code: number): boolean {
  // . _ % +
  return isDomainChar(code) || code === 46 || code === 95 || code === 37 || code === 43;
}

/** Where the local part before `at` starts, never before `floor`. */
function emailStart(value: string, at: number, floor: number): number {
  let start = at;
  while (start > floor) {
    const code = value.charCodeAt(start - 1);
    if (isLocalChar(code)) {
      start -= 1;
    } else if (code === 39 && start < at && start - 1 > floor && isLocalChar(value.charCodeAt(start - 2))) {
      start -= 1; // o'brien, but not an opening quote
    } else {
      break;
    }
  }
  return start;
}

/**
 * Where the domain after `at` ends: after the last label that can be a
 * top-level domain (two or more letters, or punycode). -1 when there is none,
 * as in `next@16.5.3` or `user@intranet`.
 */
function emailEnd(value: string, from: number): number {
  let index = from;
  let labels = 0;
  let end = -1;
  let tldStart = -1;
  for (;;) {
    const labelStart = index;
    let lettersOnly = true;
    while (index < value.length && isDomainChar(value.charCodeAt(index))) {
      if (!isLetter(value.charCodeAt(index))) lettersOnly = false;
      index += 1;
    }
    const length = index - labelStart;
    if (length === 0) break;
    labels += 1;
    if (labels > 1) {
      const punycode = length > 4 && value.slice(labelStart, labelStart + 4).toLowerCase() === "xn--";
      if ((lettersOnly && length >= 2) || punycode) {
        end = index;
        tldStart = labelStart;
      }
    }
    if (value.charCodeAt(index) !== 46) break;
    index += 1;
  }
  if (end !== -1 && end - tldStart <= 4 && ASSET_EXTENSIONS.has(value.slice(tldStart, end).toLowerCase())) {
    return -1;
  }
  return end;
}

/**
 * Redacts email addresses. Scans outward from each `@` and never back past
 * the previous one, so this is linear. The user part of a URL's authority
 * (`https://key@host/1`, the shape of a Sentry DSN) is not an address.
 */
function redactEmails(value: string): string {
  if (value.indexOf("@") === -1 && value.indexOf("%40") === -1) return value;
  let result = "";
  let copied = 0;
  let floor = 0;
  EMAIL_AT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMAIL_AT.exec(value)) !== null) {
    const at = match.index;
    const after = at + match[0].length;
    const start = emailStart(value, at, Math.max(floor, copied));
    floor = after;
    if (start === at) continue;
    if (start >= 3 && value.startsWith("://", start - 3)) continue;
    const end = emailEnd(value, after);
    if (end === -1) continue;
    result += value.slice(copied, start) + FILTERED;
    copied = end;
  }
  return copied === 0 ? value : result + value.slice(copied);
}

/**
 * Every redaction rule, with no length cap. Call `scrubText` instead; this
 * is exported only so tests can check that the rules stay linear.
 */
export function redactTextUncapped(value: string): string {
  let next = value;
  if (next.toLowerCase().includes(SHARE_COOKIE_PREFIX)) {
    next = redactShareCookies(next);
  }
  next = stripQuery(next);
  next = redactSecretPaths(next);
  // Before phones, so an address made of digits is redacted whole.
  next = redactEmails(next);
  return redactPhones(next);
}

/** The longest string `scrubText` returns; far above ordinary error text. */
export const MAX_SCRUBBED_LENGTH = 16 * 1024;
/**
 * Extra characters redacted past the cap and then dropped, so a value cut in
 * two at the edge is never kept half-redacted. Raise it for a rule that
 * needs the full length of a longer value to recognize it. An email address
 * (254 characters at most) fits.
 */
const CUT_MARGIN = 512;
const CUT_MARK = "...";

/** The first `length` characters, without half of a surrogate pair. */
function cutAt(value: string, length: number): string {
  const last = value.charCodeAt(length - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/** Every rule that applies to a free-text string, capped at `MAX_SCRUBBED_LENGTH`. */
export function scrubText(value: string): string {
  if (value.length <= MAX_SCRUBBED_LENGTH) return redactTextUncapped(value);
  const limit = MAX_SCRUBBED_LENGTH + CUT_MARGIN;
  let next: string;
  if (value.length > limit) {
    const redacted = redactTextUncapped(value.slice(0, limit));
    next = cutAt(redacted, Math.max(0, redacted.length - CUT_MARGIN));
  } else {
    next = redactTextUncapped(value);
    if (next.length <= MAX_SCRUBBED_LENGTH) return next;
  }
  return `${cutAt(next, Math.min(next.length, MAX_SCRUBBED_LENGTH - CUT_MARK.length))}${CUT_MARK}`;
}

/** Drops the query and fragment from a URL or path (absolute or relative), keeping the rest. */
export function stripUrlQuery(value: string): string {
  return value.split(/[?#]/)[0];
}

// Keys whose values are identifiers, versions or SDK metadata, never user
// data: leave them alone so trace and event IDs are never altered.
const SKIPPED_KEYS = new Set([
  "event_id",
  "trace_id",
  "span_id",
  "parent_span_id",
  "segment_id",
  "sentry.segment.id",
  "profile_id",
  "profiler_id",
  "replay_id",
  "release",
  "sentry.release",
  "dist",
  "sdk",
  "debug_meta",
  "stacktrace",
  "timestamp",
  "start_timestamp",
  "end_timestamp",
  "fingerprint",
  "sdkProcessingMetadata",
]);

const MAX_DEPTH = 12;

/** Recursively applies `scrubText` to every string, and blanks `kygr_share_*` keys. Mutates in place. */
function scrubDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubText(value);
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = scrubDeep(value[i], depth + 1);
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SKIPPED_KEYS.has(key)) continue;
    if (key.toLowerCase().startsWith(SHARE_COOKIE_PREFIX)) {
      record[key] = FILTERED;
      continue;
    }
    record[key] = scrubDeep(record[key], depth + 1);
  }
  return record;
}

// ---------------------------------------------------------------------------
// Events

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Structural subset of Sentry's Event (errors and, in the static lifecycle, transactions). */
export type ScrubbableEvent = {
  message?: unknown;
  transaction?: unknown;
  request?: unknown;
  user?: unknown;
  contexts?: unknown;
  breadcrumbs?: unknown;
  spans?: unknown;
  [key: string]: unknown;
};

const REQUEST_KEPT_KEYS = new Set(["url", "method"]);
const USER_KEPT_KEYS = new Set(["id"]);
const URL_CONTEXT_KEYS = ["request_path", "router_path", "url", "path"];

function scrubRequest(request: unknown): unknown {
  if (!isRecord(request)) return request;
  const kept: Rec = {};
  for (const key of Object.keys(request)) {
    if (REQUEST_KEPT_KEYS.has(key)) kept[key] = request[key];
  }
  if (typeof kept.url === "string") kept.url = stripUrlQuery(kept.url);
  return kept;
}

function scrubUser(user: unknown): unknown {
  if (!isRecord(user)) return user;
  const kept: Rec = {};
  for (const key of Object.keys(user)) {
    if (USER_KEPT_KEYS.has(key)) kept[key] = user[key];
  }
  return kept;
}

function scrubContexts(contexts: unknown): void {
  if (!isRecord(contexts)) return;
  for (const context of Object.values(contexts)) {
    if (!isRecord(context)) continue;
    for (const key of URL_CONTEXT_KEYS) {
      if (typeof context[key] === "string") context[key] = stripUrlQuery(context[key] as string);
    }
    // The trace context of a static transaction carries the root span's data.
    if (isRecord(context.data)) context.data = scrubSpanFields(context.data);
  }
}

const BREADCRUMB_URL_KEYS = ["url", "from", "to"];

/**
 * The SDK keeps every `console.*` argument in `data.arguments` and joins them
 * into `message`. Later arguments are often raw errors, so only a leading
 * string (the call site's label) is kept.
 */
function dropConsoleArguments(breadcrumb: Rec, data: Rec): void {
  if (!("arguments" in data)) return;
  if (breadcrumb.category !== "console" && data.logger !== "console") return;
  const args = data.arguments;
  delete data.arguments;
  const label: unknown = Array.isArray(args) ? args[0] : undefined;
  breadcrumb.message = typeof label === "string" ? label : FILTERED;
}

/** `beforeBreadcrumb`, and used on the breadcrumbs inside each event. */
export function scrubBreadcrumb<B>(breadcrumb: B): B {
  if (!isRecord(breadcrumb)) return breadcrumb;
  const data = breadcrumb.data;
  if (isRecord(data)) {
    dropConsoleArguments(breadcrumb, data);
    for (const key of BREADCRUMB_URL_KEYS) {
      if (typeof data[key] === "string") data[key] = stripUrlQuery(data[key] as string);
    }
    (breadcrumb as Rec).data = scrubSpanFields(data);
  }
  scrubDeep(breadcrumb);
  return breadcrumb;
}

function scrubEventInPlace(event: ScrubbableEvent): void {
  if ("request" in event) event.request = scrubRequest(event.request);
  if ("user" in event) event.user = scrubUser(event.user);
  if (typeof event.transaction === "string") event.transaction = stripUrlQuery(event.transaction);
  scrubContexts(event.contexts);
  if (Array.isArray(event.breadcrumbs)) event.breadcrumbs.forEach((crumb) => scrubBreadcrumb(crumb));
  if (Array.isArray(event.spans)) event.spans.forEach((span) => scrubSpan(span));
  scrubDeep(event);
}

/** `beforeSend`: every error event, every route. */
export function scrubEvent<E>(event: E): E {
  if (isRecord(event)) scrubEventInPlace(event as ScrubbableEvent);
  return event;
}

/**
 * `beforeSendTransaction` for the static trace lifecycle (not wired while
 * `SENTRY_TRACE_LIFECYCLE` is 'stream'; see the module comment): the request
 * metadata, contexts (including the root span's data), breadcrumbs and every
 * child span.
 */
export function scrubTransactionEvent<E>(event: E): E {
  return scrubEvent(event);
}

// ---------------------------------------------------------------------------
// Spans

/** Attribute keys that can carry headers, cookies, bodies, the query, or who the user is. */
const DROPPED_SPAN_KEY =
  /^(http\.(request|response)\.(body|header|cookie)|http\.request\.method_original_body|http\.query|url\.query|url\.fragment|client\.address|client\.port|user\.|user_agent\.|http\.client_ip|net\.peer\.|net\.host\.|net\.sock\.|network\.peer\.|network\.local\.|server\.address\.ip|enduser\.)/i;

const SPAN_URL_KEYS = new Set([
  "url.full",
  "url.path",
  "url",
  "http.url",
  "http.target",
  "http.route",
  "next.route",
  "next.rsc_page_path",
  "next.page",
  "sentry.segment.name",
]);

/** Drops sensitive attribute keys and strips the query from URL attributes (works on raw and `{ value }` attributes). */
function scrubSpanFields(fields: Rec): Rec {
  for (const key of Object.keys(fields)) {
    if (DROPPED_SPAN_KEY.test(key)) {
      delete fields[key];
      continue;
    }
    if (!SPAN_URL_KEYS.has(key)) continue;
    const value = fields[key];
    if (typeof value === "string") fields[key] = stripUrlQuery(value);
    else if (isRecord(value) && typeof value.value === "string") value.value = stripUrlQuery(value.value);
  }
  return fields;
}

/** Structural subset of StreamedSpanJSON (`name`, `attributes`) and static SpanJSON (`description`, `data`). */
export type ScrubbableSpan = {
  name?: unknown;
  description?: unknown;
  attributes?: unknown;
  data?: unknown;
  [key: string]: unknown;
};

/** `beforeSendSpan`: every span (streamed or static shape), every route. */
export function scrubSpan<S>(span: S): S {
  if (!isRecord(span)) return span;
  const target = span as ScrubbableSpan;
  if (isRecord(target.attributes)) scrubSpanFields(target.attributes);
  if (isRecord(target.data)) scrubSpanFields(target.data);
  if (typeof target.name === "string") target.name = stripUrlQuery(target.name);
  if (typeof target.description === "string") target.description = stripUrlQuery(target.description);
  scrubDeep(target);
  return span;
}

// ---------------------------------------------------------------------------
// Dynamic sampling context

type DynamicSamplingContextLike = { transaction?: string; [key: string]: unknown };

/** The DSC keys the SDK itself writes; anything else came from someone's `baggage`. */
const DSC_KEPT_KEYS = new Set([
  "trace_id",
  "public_key",
  "org_id",
  "release",
  "environment",
  "transaction",
  "sample_rate",
  "sample_rand",
  "sampled",
  "replay_id",
]);

/** Structural subset of Sentry's Client: the `createDsc` and `beforeEnvelope` hooks. */
type ClientWithPrivacyHooks = {
  on(hook: "createDsc", callback: (dsc: DynamicSamplingContextLike) => void): unknown;
  on(hook: "beforeEnvelope", callback: (envelope: unknown) => void): unknown;
};

/**
 * Scrubs the DSC in place: unknown keys are dropped, and `transaction` loses
 * its query and any phone, email, webhook or share value. The other kept keys are IDs,
 * versions and sample rates (never run through the phone pattern, which a
 * `sample_rand` like 0.4785550123 would match).
 */
export function scrubDynamicSamplingContext(dsc: DynamicSamplingContextLike): void {
  for (const key of Object.keys(dsc)) {
    if (!DSC_KEPT_KEYS.has(key)) delete dsc[key];
  }
  if (typeof dsc.transaction === "string") dsc.transaction = scrubText(stripUrlQuery(dsc.transaction));
}

/** Scrubs the DSC (`trace`) in an envelope's header, including one frozen from incoming `baggage`. */
export function scrubEnvelopeHeader(envelope: unknown): void {
  if (!Array.isArray(envelope)) return;
  const header = envelope[0];
  if (isRecord(header) && isRecord(header.trace)) {
    scrubDynamicSamplingContext(header.trace as DynamicSamplingContextLike);
  }
}

/** Add to `integrations` in every Sentry config: scrubs each DSC as the SDK creates it and as it is sent. */
export function sentryPrivacyIntegration() {
  return {
    name: "KygrPrivacy",
    setup(client: ClientWithPrivacyHooks) {
      client.on("createDsc", scrubDynamicSamplingContext);
      client.on("beforeEnvelope", scrubEnvelopeHeader);
    },
  };
}

/**
 * For the server and edge configs: never attach `sentry-trace` or `baggage`
 * to outgoing requests (Twilio, Notion, Resend, Supabase). The browser keeps
 * the SDK's same-origin default.
 */
export const SERVER_TRACE_PROPAGATION_TARGETS: string[] = [];

// ---------------------------------------------------------------------------
// Options shared by sentry.server.config.ts, sentry.edge.config.ts and
// src/instrumentation-client.ts.

export const sentryPrivacyOptions = {
  traceLifecycle: SENTRY_TRACE_LIFECYCLE,
  dataCollection: SENTRY_DATA_COLLECTION,
  beforeSend: scrubEvent,
  beforeSendSpan: scrubSpan,
  beforeBreadcrumb: scrubBreadcrumb,
};
