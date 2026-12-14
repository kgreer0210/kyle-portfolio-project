/**
 * Proof of SMS opt-in from the public /sms form. Pure: parsing, validation,
 * and the shape of the stored consent record. No I/O, so the browser form can
 * share the phone validation with the API route.
 */

import { CANONICAL_SITE_URL } from "@/lib/siteUrl";

export const MAX_NAME_LENGTH = 100;
/** The production /sms page, stored as the page URL of production submissions. */
export const SMS_PAGE_URL = `${CANONICAL_SITE_URL}/sms`;
const MAX_USER_AGENT_LENGTH = 1024;
const CANONICAL_HOSTS = new Set(["kygrsolutions.com", "www.kygrsolutions.com"]);

// Formatting people type around a number. Anything else is rejected.
const FORMATTING = /[\s().-]/g;

/**
 * Normalize a typed US mobile number to E.164 (`+1XXXXXXXXXX`). Accepts 10
 * digits, or 11 starting with 1, with an optional leading `+`. Area code and
 * exchange must start with 2-9 and must not be N11 service codes. Returns null
 * for anything else.
 */
export function normalizeUsMobileNumber(input: string): string | null {
  const compact = input.trim().replace(FORMATTING, "");
  const match = /^\+?(\d+)$/.exec(compact);
  if (!match) return null;

  const digits = match[1];
  const national =
    digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (national.length !== 10) return null;

  const area = national.slice(0, 3);
  const exchange = national.slice(3, 6);
  const valid =
    /^[2-9]\d\d$/.test(area) &&
    /^[2-9]\d\d$/.test(exchange) &&
    !area.endsWith("11") &&
    !exchange.endsWith("11");
  return valid ? `+1${national}` : null;
}

export interface SmsConsentFieldErrors {
  name?: string;
  phone?: string;
}

export interface SmsConsentSubmission {
  name: string;
  phoneE164: string;
  consent: boolean;
}

export type SmsConsentParseResult =
  | { ok: true; value: SmsConsentSubmission }
  | { ok: false; errors: SmsConsentFieldErrors };

/** A checked box arrives as `true` (JSON) or "on"/"yes"/"true" (form post). */
function isChecked(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  return ["on", "yes", "true"].includes(value.trim().toLowerCase());
}

/** Validate a submission from either the JSON fetch or a plain form post. */
export function parseSmsConsentInput(
  raw: Record<string, unknown>,
): SmsConsentParseResult {
  const errors: SmsConsentFieldErrors = {};

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) {
    errors.name = "Name is required";
  } else if (name.length > MAX_NAME_LENGTH) {
    errors.name = `Name must be ${MAX_NAME_LENGTH} characters or fewer`;
  }

  const phone = typeof raw.phone === "string" ? raw.phone : "";
  const phoneE164 = phone.trim() ? normalizeUsMobileNumber(phone) : null;
  if (!phone.trim()) {
    errors.phone = "Mobile number is required";
  } else if (!phoneE164) {
    errors.phone = "Enter a valid US mobile number, like (478) 555-0123";
  }

  if (errors.name || errors.phone || !phoneE164) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: { name, phoneE164, consent: isChecked(raw.consent) },
  };
}

/**
 * How a row in `public.sms_consents` was given: the /sms form, or a keyword
 * (STOP, START, ...) texted to the Business number. See the migration and
 * docs/domain/a2p-consent.md for the "opted out now" rule
 * (`sms_is_opted_out`).
 */
export type SmsConsentMethod = "web_form" | "sms_keyword";

/** Web form row stored in `public.sms_consents`, one per submission. */
export interface SmsConsentRecord {
  method: "web_form";
  name: string;
  phone_e164: string;
  consent: boolean;
  consent_text: string;
  consent_version: string;
  /** When the form was submitted (UTC ISO). */
  occurred_at: string;
  ip_address: string | null;
  user_agent: string | null;
  page_url: string;
}

function clip(value: string | null | undefined, max: number): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * The page URL stored with a submission, owned by the server: the production
 * /sms page, or for a preview deployment the request's own origin + "/sms".
 * Never the submitted value or the Referer, and never credentials, a query,
 * or a fragment (URL.origin carries none of them).
 */
export function smsPageUrlFor(requestUrl: string): string {
  try {
    const url = new URL(requestUrl);
    if (CANONICAL_HOSTS.has(url.hostname)) return SMS_PAGE_URL;
    if (url.protocol !== "https:" && url.protocol !== "http:") return SMS_PAGE_URL;
    return `${url.origin}/sms`;
  } catch {
    return SMS_PAGE_URL;
  }
}

/**
 * The proof-of-consent record. `consentText` is the server-owned text for the
 * `consentVersion` the form submitted (see `resolveSmsConsentText`), never
 * text sent by the browser.
 */
export function buildSmsConsentRecord({
  submission,
  consentVersion,
  consentText,
  ipAddress,
  userAgent,
  pageUrl,
  now,
}: {
  submission: SmsConsentSubmission;
  consentVersion: string;
  consentText: string;
  ipAddress: string | null;
  userAgent: string | null;
  pageUrl: string;
  now: Date;
}): SmsConsentRecord {
  return {
    method: "web_form",
    name: submission.name,
    phone_e164: submission.phoneE164,
    consent: submission.consent,
    consent_text: consentText,
    consent_version: consentVersion,
    occurred_at: now.toISOString(),
    ip_address: ipAddress,
    user_agent: clip(userAgent, MAX_USER_AGENT_LENGTH),
    page_url: pageUrl,
  };
}
