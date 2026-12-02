/**
 * Keeps /sms opt-in data out of Sentry.
 *
 * /api/sms-consent receives a name, a mobile number, the checkbox state, and
 * the consent version. /privacy says that data goes only to our database and
 * Twilio, so Sentry must never see it. Three layers, all wired in
 * sentry.server.config.ts and sentry.edge.config.ts:
 *
 * 1. `ignoreSmsConsentRequestBody` on the server's httpIntegration, so the SDK
 *    never reads the body of a request to this route.
 * 2. `scrubSmsConsentEvent` as `beforeSend`, which removes the request body,
 *    cookies, headers, query string, and client IP from any error event for
 *    this route, in case something else attached them.
 * 3. `scrubSmsConsentSpan` as `beforeSendSpan`, which removes request body,
 *    header, and cookie attributes from spans for this route.
 *
 * The /sms page itself gets the same treatment: the no-JavaScript post
 * redirects there with a one-time notice cookie (src/lib/smsFormNotice.ts),
 * and the page's request carries it as a header. Neither holds personal data,
 * but cookies, headers, query strings, and IPs for /sms are dropped all the
 * same, so a stray query parameter can never reach Sentry.
 *
 * Events and spans for every other route pass through unchanged.
 */

export const SMS_CONSENT_PATH = "/api/sms-consent";
export const SMS_PAGE_PATH = "/sms";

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

/** For httpIntegration's `ignoreRequestBody`: never read a body sent to /sms or /api/sms-consent. */
export function ignoreSmsConsentRequestBody(url: string): boolean {
  return isSmsFormUrl(url);
}

/** "POST /api/sms-consent" or "GET /sms" style names: true when the path part is one of these routes. */
function nameMatches(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const path = name.trim().split(/\s+/).pop();
  return isSmsFormUrl(path);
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

function isSmsConsentEvent(event: ScrubbableEvent): boolean {
  const nextjs = event.contexts?.nextjs;
  return (
    isSmsFormUrl(event.request?.url) ||
    nameMatches(event.transaction) ||
    isSmsFormUrl(nextjs?.request_path) ||
    isSmsFormUrl(nextjs?.router_path)
  );
}

/** `beforeSend`: strip request data from error events for /api/sms-consent and /sms. */
export function scrubSmsConsentEvent<E extends ScrubbableEvent>(event: E): E {
  if (!isSmsConsentEvent(event)) return event;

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
        request.url = SMS_CONSENT_PATH;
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

function spanIsSmsConsent(span: ScrubbableSpan, fields: Record<string, unknown>): boolean {
  if (nameMatches(span.name) || nameMatches(span.description)) return true;
  return SPAN_URL_KEYS.some((key) => isSmsFormUrl(fields[key]));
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

/** `beforeSendSpan`: strip request body, header, cookie, query, and IP attributes from /api/sms-consent and /sms spans. */
export function scrubSmsConsentSpan<S extends ScrubbableSpan>(span: S): S {
  const fields = span.attributes ?? span.data ?? {};
  if (!spanIsSmsConsent(span, fields)) return span;
  if (span.attributes) span.attributes = stripFields(span.attributes);
  if (span.data) span.data = stripFields(span.data);
  return span;
}
