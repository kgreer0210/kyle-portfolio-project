import { SMS_BUSINESS_NUMBER } from "./contact";

/**
 * The SMS opt-in consent shown on /sms. The form submits the version it
 * rendered; the server stores the text it owns for that version, never text
 * sent by the browser, and rejects an unknown or stale version with a
 * "please reload" message. Change the wording only together with a new
 * version string.
 */
export const SMS_CONSENT_VERSION = "sms-consent-v1-2026-12-02";

/** The checkbox label before its Terms and Privacy Policy links. */
export const SMS_CONSENT_STATEMENT =
  "I agree to receive customer care text messages from KYGR Solutions LLC at the mobile number provided, about my support requests and project updates. Message frequency varies. Message & data rates may apply. Reply HELP for help, STOP to opt out. Consent is not a condition of purchase.";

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

export const SMS_OPTED_IN_MESSAGE = `Thanks, I got your info and you're set. Save ${SMS_BUSINESS_NUMBER} in your contacts as KYGR Solutions.`;
export const SMS_NOT_OPTED_IN_MESSAGE =
  "Thanks, I got your info. You haven't opted in to text messages.";
/** A checked form for a number whose latest keyword text was STOP. */
export const SMS_STOPPED_MESSAGE = `Thanks, I got your info. This number texted STOP earlier, so I won't text it until you text START to ${SMS_BUSINESS_NUMBER}.`;
export const SMS_STALE_CONSENT_MESSAGE =
  "This page has changed since you opened it. Please reload it and submit again.";

/**
 * Outcomes of an /sms submission. The no-JavaScript post redirects to
 * /sms?status=<one of these>.
 */
export type SmsFormStatus =
  | "opted-in"
  | "not-opted-in"
  | "stopped"
  | "stale"
  | "invalid"
  | "rate-limited"
  | "error";

export const SMS_FORM_STATUSES: readonly SmsFormStatus[] = [
  "opted-in",
  "not-opted-in",
  "stopped",
  "stale",
  "invalid",
  "rate-limited",
  "error",
];
