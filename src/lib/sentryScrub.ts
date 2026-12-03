/**
 * Keeps personal data on a few sensitive routes out of Sentry.
 *
 * - `/api/sms-consent` receives a name, a mobile number, the checkbox state,
 *   and the consent version. /privacy says that data goes only to our
 *   database and Twilio. The `/sms` page gets a one-time notice cookie
 *   (src/lib/smsFormNotice.ts) and its request carries it as a header.
 * - `/api/twilio/sms` is Twilio's inbound webhook: its form body is a
 *   client's phone number and raw text.
 * - `/api/share-target` receives the text Kyle shares from Android, and the
 *   quick-add page (`/admin/tickets/new`) reads it back from the handoff
 *   cookies (`kygr_share_*`, src/lib/sharedTextHandoff.ts). The quick-add
 *   form posts that text to `/api/admin/tickets/logged` (and `/suggest`).
 *
 * Layers, all wired in sentry.server.config.ts and sentry.edge.config.ts:
 *
 * 1. `ignoreSensitiveRequestBody` on the server's httpIntegration, so the SDK
 *    never reads the body of a request to these routes.
 * 2. `scrubSensitiveEvent` as `beforeSend`, which removes the request body,
 *    cookies, headers, query string, and client IP from any error event for
 *    these routes, in case something else attached them.
 * 3. `scrubSensitiveSpan` as `beforeSendSpan`, which removes request body,
 *    header, cookie, query, and IP attributes from spans for these routes,
 *    and the query from their names and descriptions.
 * 4. Both hooks also blank the value of any `kygr_share_*` handoff cookie
 *    wherever it appears in an event or span on any route.
 *
 * Everything else on other routes passes through unchanged.
 */

export const SMS_CONSENT_PATH = "/api/sms-consent";
export const SMS_PAGE_PATH = "/sms";
export const TWILIO_SMS_PATH = "/api/twilio/sms";
export const SHARE_TARGET_PATH = "/api/share-target";
/** The quick-add page; same as `quickAddPath` in src/lib/adminManifest.ts (kept literal so the edge config stays dependency-free). */
export const QUICK_ADD_PATH = "/admin/tickets/new";
export const LOGGED_TICKET_PATHS = ["/api/admin/tickets/logged", "/api/admin/tickets/logged/suggest"];

const SENSITIVE_PATHS = new Set([
  SMS_CONSENT_PATH,
  SMS_PAGE_PATH,
  TWILIO_SMS_PATH,
  SHARE_TARGET_PATH,
  QUICK_ADD_PATH,
  ...LOGGED_TICKET_PATHS,
]);

/** Name prefix of the Android share handoff cookies (SHARE_COOKIE_PREFIX). */
const SHARE_COOKIE_PREFIX = "kygr_share_";
const SHARE_COOKIE_PAIR = /(kygr_share_[A-Za-z0-9_]*)=[^;,\s&"']*/gi;
const FILTERED = "[Filtered]";

function normalizedPath(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return new URL(value, "http://localhost").pathname.toLowerCase().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** True when a URL or path (absolute or relative, with or without a query) is /api/sms-consent. */
export function isSmsConsentUrl(value: unknown): boolean {
  return normalizedPath(value) === SMS_CONSENT_PATH;
}

/** True for /api/sms-consent or the /sms page (absolute or relative, any query). */
export function isSmsFormUrl(value: unknown): boolean {
  const path = normalizedPath(value);
  return path === SMS_CONSENT_PATH || path === SMS_PAGE_PATH;
}

/** True for any route whose request data must never reach Sentry (see the list above). */
export function isSensitiveUrl(value: unknown): boolean {
  const path = normalizedPath(value);
  return path !== null && SENSITIVE_PATHS.has(path);
}

/** For httpIntegration's `ignoreRequestBody`: never read a body sent to a sensitive route. */
export function ignoreSensitiveRequestBody(url: string): boolean {
  return isSensitiveUrl(url);
}

/** "POST /api/twilio/sms" or "GET /sms?x=1" style names: true when the path part is a sensitive route. */
function nameMatches(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const path = name.trim().split(/\s+/).pop();
  return isSensitiveUrl(path);
}

/** Drops the query and fragment from the path part of a span name or description. */
function stripNameQuery(name: string): string {
  return name.replace(/[?#]\S*/g, "");
}

/** Blanks every `kygr_share_*=value` pair in a string (cookie header, URL, message). */
function scrubShareCookieText(value: string): string {
  if (!value.toLowerCase().includes(SHARE_COOKIE_PREFIX)) return value;
  return value.replace(SHARE_COOKIE_PAIR, `$1=${FILTERED}`);
}

/**
 * Recursively blanks share-cookie values: `kygr_share_*` keys get "[Filtered]"
 * and strings lose the values of `kygr_share_*=` pairs. Returns the same
 * object when nothing matched, so other events stay byte-for-byte unchanged.
 */
function scrubShareCookies<T>(value: T, depth = 0): T {
  if (depth > 12) return value;
  if (typeof value === "string") return scrubShareCookieText(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const scrubbed = scrubShareCookies(item, depth + 1);
      if (scrubbed !== item) changed = true;
      return scrubbed;
    });
    return (changed ? next : value) as T;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const scrubbed = key.toLowerCase().startsWith(SHARE_COOKIE_PREFIX)
        ? FILTERED
        : scrubShareCookies(item, depth + 1);
      if (scrubbed !== item) changed = true;
      next[key] = scrubbed;
    }
    if (!changed) return value;
    // Mutate in place so callers holding the SDK's object see the change.
    Object.assign(value as Record<string, unknown>, next);
    return value;
  }
  return value;
}

// Structural subsets of Sentry's ErrorEvent and span JSON, so this module
// doesn't depend on SDK internals and is easy to test.
type ScrubbableEvent = {
  request?: {
    url?: string;
    data?: unknown;
    cookies?: unknown;
    headers?: unknown;
    query_string?: unknown;
  };
  transaction?: string;
  contexts?: { [key: string]: { [key: string]: unknown } | undefined };
  user?: { ip_address?: unknown };
};

function isSensitiveEvent(event: ScrubbableEvent): boolean {
  const nextjs = event.contexts?.nextjs;
  return (
    isSensitiveUrl(event.request?.url) ||
    nameMatches(event.transaction) ||
    isSensitiveUrl(nextjs?.request_path) ||
    isSensitiveUrl(nextjs?.router_path)
  );
}

/** `beforeSend`: strip request data from error events for sensitive routes, and share-cookie values from every event. */
export function scrubSensitiveEvent<E extends ScrubbableEvent>(event: E): E {
  scrubShareCookies(event);
  if (!isSensitiveEvent(event)) return event;
  if (typeof event.transaction === "string") event.transaction = stripNameQuery(event.transaction);

  if (event.request) {
    const request = { ...event.request };
    delete request.data;
    delete request.cookies;
    delete request.headers;
    delete request.query_string;
    if (typeof request.url === "string") {
      // Keep the path for grouping; drop any query or fragment.
      try {
        const url = new URL(request.url, "http://localhost");
        request.url = /^[a-z][a-z0-9+.-]*:/i.test(request.url)
          ? `${url.origin}${url.pathname}`
          : url.pathname;
      } catch {
        delete request.url;
      }
    }
    event.request = request;
  }

  if (event.user && "ip_address" in event.user) {
    const user = { ...event.user };
    delete user.ip_address;
    event.user = user;
  }

  return event;
}

type ScrubbableSpan = {
  name?: string;
  attributes?: Record<string, unknown>;
  data?: Record<string, unknown>;
  description?: string;
};

// Attribute keys that can carry the request body, headers, cookies, query, or IP.
const SENSITIVE_SPAN_KEY =
  /^(http\.request\.(body|header|cookie)|url\.query|http\.query|user\.ip_address|client\.address)/;

const SPAN_URL_KEYS = ["url.full", "url.path", "http.target", "http.url", "http.route", "next.route"];

function spanIsSensitive(span: ScrubbableSpan, fields: Record<string, unknown>): boolean {
  if (nameMatches(span.name) || nameMatches(span.description)) return true;
  return SPAN_URL_KEYS.some((key) => isSensitiveUrl(fields[key]));
}

function stripFields(fields: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_SPAN_KEY.test(key)) continue;
    kept[key] = SPAN_URL_KEYS.includes(key) ? stripQuery(value) : value;
  }
  return kept;
}

function stripQuery(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return value.split(/[?#]/)[0];
}

/**
 * `beforeSendSpan`: strip request body, header, cookie, query, and IP
 * attributes, and the query in the name and description, from spans for
 * sensitive routes; blank share-cookie values in every span.
 */
export function scrubSensitiveSpan<S extends ScrubbableSpan>(span: S): S {
  scrubShareCookies(span);
  const fields = span.attributes ?? span.data ?? {};
  if (!spanIsSensitive(span, fields)) return span;
  if (span.attributes) span.attributes = stripFields(span.attributes);
  if (span.data) span.data = stripFields(span.data);
  if (typeof span.name === "string") span.name = stripNameQuery(span.name);
  if (typeof span.description === "string") span.description = stripNameQuery(span.description);
  return span;
}
