import { SMS_BUSINESS_NUMBER } from "./contact";

/**
 * The SMS opt-in consent shown on /sms. The stored proof of consent uses
 * these server-side values, never text sent by the browser, so the record
 * always matches what the page showed. Change the wording only together with
 * a new version string.
 */
export const SMS_CONSENT_VERSION = "sms-consent-v1-2026-12-02";

/** The checkbox label before its Terms and Privacy Policy links. */
export const SMS_CONSENT_STATEMENT =
  "I agree to receive customer care text messages from KYGR Solutions LLC at the mobile number provided, about my support requests and project updates. Message frequency varies. Message & data rates may apply. Reply HELP for help, STOP to opt out. Consent is not a condition of purchase.";

/** The full checkbox label exactly as rendered, links included. */
export const SMS_CONSENT_TEXT = `${SMS_CONSENT_STATEMENT} Terms · Privacy Policy`;

export const SMS_OPTED_IN_MESSAGE = `Thanks — you're set. Save ${SMS_BUSINESS_NUMBER} in your contacts as KYGR Solutions.`;
export const SMS_NOT_OPTED_IN_MESSAGE =
  "Thanks — we got your info. You have not opted in to text messages.";
