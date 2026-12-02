import { SMS_BUSINESS_NUMBER } from "./contact";

/**
 * The SMS opt-in consent shown on /sms. The form submits the version it
 * rendered; the server stores the text it owns for that version, never text
 * sent by the browser, and rejects an unknown or stale version with a
 * "please reload" message. Change the wording only together with a new
 * version string.
 */
export const SMS_CONSENT_VERSION = "sms-consent-v2-2026-12-02";

/** The checkbox label before its Terms and Privacy Policy links. */
export const SMS_CONSENT_STATEMENT =
  "I agree to receive customer care text messages from Kyle at KYGR Solutions LLC at the mobile number provided, about my support requests and project updates. Message frequency varies. Message & data rates may apply. Reply HELP for help, STOP to opt out. Consent is not a condition of purchase.";

/** The full checkbox label exactly as rendered, links included. */
export const SMS_CONSENT_TEXT = `${SMS_CONSENT_STATEMENT} Terms · Privacy Policy`;

/**
 * Consent text for each version the server accepts. Only the current version
 * is accepted: a page rendered with older wording must be reloaded, so the
 * stored text is always what the visitor saw.
 */
const SMS_CONSENT_TEXTS: Readonly<Record<string, string>> = {
  [SMS_CONSENT_VERSION]: SMS_CONSENT_TEXT,
};

/** The server-owned consent text for a submitted version, or null if unknown or stale. */
export function resolveSmsConsentText(version: unknown): string | null {
  if (typeof version !== "string") return null;
  return Object.prototype.hasOwnProperty.call(SMS_CONSENT_TEXTS, version)
    ? SMS_CONSENT_TEXTS[version]
    : null;
}

/**
 * Every checked submission gets this same message. It never says whether the
 * number texted STOP before: the submitter isn't verified, and the route never
 * looks up STOP status. Kyle's notice email carries only the name and the
 * sms_consents row id; he checks sms_is_opted_out before texting.
 *
 * The no-JavaScript confirmation uses it too, for checked and unchecked posts
 * alike: that path never records which way the box went outside the database.
 */
export const SMS_SUBMITTED_MESSAGE = `Thanks, I got your info. If you ever texted STOP to ${SMS_BUSINESS_NUMBER}, text START to that number to turn texts back on.`;
export const SMS_CHECKED_MESSAGE = SMS_SUBMITTED_MESSAGE;
export const SMS_UNCHECKED_MESSAGE =
  "Thanks, I got your info. You haven't opted in to text messages.";
export const SMS_STALE_CONSENT_MESSAGE =
  "This page has changed since you opened it. Please reload it and submit again.";

/**
 * The no-JavaScript post's one-time notice, carried to /sms in a short-lived
 * cookie (src/lib/smsFormNotice.ts), never in the URL. "submitted" covers
 * checked and unchecked posts alike: no notice says which way the box went.
 */
export type SmsFormNotice =
  | "submitted"
  | "stale"
  | "invalid"
  | "rate-limited"
  | "error";

export const SMS_FORM_NOTICES: readonly SmsFormNotice[] = [
  "submitted",
  "stale",
  "invalid",
  "rate-limited",
  "error",
];
