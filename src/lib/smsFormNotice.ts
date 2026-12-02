import { NextResponse, type NextRequest } from "next/server";
import { SMS_FORM_NOTICES, type SmsFormNotice } from "@/data/smsConsent";

/**
 * The no-JavaScript /sms form's one-time notice.
 *
 * A native form post to /api/sms-consent ends with a 303 to a plain /sms (no
 * query string, so nothing about the submission is in a URL that analytics or
 * Sentry traces could collect). The outcome rides in a short-lived cookie
 * that holds only a generic notice ("submitted", or an error kind), never the
 * checkbox state, name, or number. middleware.ts reads it on the next /sms
 * request, hands it to the page in a request header, and clears it, so the
 * page shows the notice once.
 *
 * Safari-safe attributes only: Path, Max-Age, HttpOnly, SameSite=Lax, and
 * Secure on HTTPS. Secure is left off on plain-HTTP local dev, where Safari
 * drops Secure cookies even on localhost.
 */

export const SMS_FORM_NOTICE_COOKIE = "sms_form_notice";
/** Request header middleware.ts sets for the /sms page. Never trusted from the client. */
export const SMS_FORM_NOTICE_HEADER = "x-sms-form-notice";
export const SMS_FORM_NOTICE_PATH = "/sms";
/** Long enough to follow the redirect, short enough that it can't linger. */
export const SMS_FORM_NOTICE_MAX_AGE_SECONDS = 60;

export function parseSmsFormNotice(value: unknown): SmsFormNotice | undefined {
  return SMS_FORM_NOTICES.find((notice) => notice === value);
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function cookieAttributes(maxAge: number, secure: boolean): string {
  return [
    `Path=${SMS_FORM_NOTICE_PATH}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    ...(secure ? ["Secure"] : []),
    "SameSite=Lax",
  ].join("; ");
}

/** The Set-Cookie value that carries a notice to the next /sms load. */
export function smsFormNoticeSetCookie(notice: SmsFormNotice, requestUrl: string): string {
  return `${SMS_FORM_NOTICE_COOKIE}=${notice}; ${cookieAttributes(
    SMS_FORM_NOTICE_MAX_AGE_SECONDS,
    isHttps(requestUrl),
  )}`;
}

/** The Set-Cookie value that clears the notice. */
export function smsFormNoticeClearCookie(requestUrl: string): string {
  return `${SMS_FORM_NOTICE_COOKIE}=; ${cookieAttributes(0, isHttps(requestUrl))}`;
}

/** The 303 back to a plain /sms after a no-JavaScript post. */
export function smsFormRedirect(notice: SmsFormNotice, requestUrl: string): NextResponse {
  const response = NextResponse.redirect(new URL(SMS_FORM_NOTICE_PATH, requestUrl), 303);
  response.headers.append("Set-Cookie", smsFormNoticeSetCookie(notice, requestUrl));
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function isPrefetch(request: NextRequest): boolean {
  return (
    request.headers.has("next-router-prefetch") ||
    request.headers.get("purpose") === "prefetch" ||
    (request.headers.get("sec-purpose") ?? "").includes("prefetch")
  );
}

/**
 * middleware.ts for /sms: pass the notice (if any) to the page and clear the
 * cookie. A client-sent notice header is always dropped. Prefetches leave the
 * cookie alone so they can't use up the notice before the real page load.
 */
export function handleSmsPageRequest(request: NextRequest): NextResponse {
  const headers = new Headers(request.headers);
  headers.delete(SMS_FORM_NOTICE_HEADER);

  const raw = request.cookies.get(SMS_FORM_NOTICE_COOKIE)?.value;
  const consume = raw !== undefined && !isPrefetch(request);
  const notice = consume ? parseSmsFormNotice(raw) : undefined;
  if (notice) headers.set(SMS_FORM_NOTICE_HEADER, notice);

  const response = NextResponse.next({ request: { headers } });
  if (consume) {
    response.headers.append("Set-Cookie", smsFormNoticeClearCookie(request.url));
  }
  return response;
}
