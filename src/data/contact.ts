/**
 * Kyle's published contact details and external links. This is the only place
 * these values are written; import them everywhere else.
 */

/** Consult call: the 30-minute Calendly booking page. */
export const CONSULT_CALL_URL =
  "https://calendly.com/kylegreer-kygrsolutions/30min";

export const PHONE_DISPLAY = "(478) 777-1266";
export const PHONE_E164 = "+14787771266";
export const PHONE_HREF = `tel:${PHONE_E164}`;
/** schema.org telephone format. */
export const PHONE_SCHEMA = "+1-478-777-1266";

export const BUSINESS_EMAIL = "info@kygrsolutions.com";
export const EMAIL_HREF = `mailto:${BUSINESS_EMAIL}`;

export const GOOGLE_REVIEWS_URL =
  "https://search.google.com/local/reviews?placeid=ChIJ_7MnBwA7RQoRIdHZRWH_hw8";

/**
 * The Business number: the Twilio texting line for the SMS program (Privacy
 * Policy, Terms, and the /sms opt-in page). Not the phone number above, which
 * stays the line for calls.
 */
export const SMS_BUSINESS_NUMBER = "(478) 777-5799";
export const SMS_BUSINESS_NUMBER_E164 = "+14787775799";
export const SMS_BUSINESS_NUMBER_HREF = `sms:${SMS_BUSINESS_NUMBER_E164}`;

/** Registered legal entity named on the legal pages and the SMS consent. */
export const LEGAL_ENTITY_NAME = "KYGR Solutions LLC";
/** Contact email published on the legal pages. */
export const LEGAL_CONTACT_EMAIL = "kylegreer@kygrsolutions.com";
export const LEGAL_MAILING_ADDRESS = "162 Amelia Drive, Byron, GA 31008";
/** Effective date shown on the Privacy Policy and Terms. */
export const LEGAL_EFFECTIVE_DATE = "December 2, 2026";
