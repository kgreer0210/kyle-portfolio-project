/**
 * A number's SMS consent status, as the admin sees it. Pure, so the admin
 * forms can share it; `smsConsentStore.ts` reads it on the server.
 */
import { SMS_BUSINESS_NUMBER } from "@/data/contact";

/** What `public.sms_consent_status` answers. */
export type SmsConsentStatus = "opted_in" | "no_consent" | "opted_out";

export const smsConsentStatusLabels: Record<SmsConsentStatus, string> = {
  opted_in: "Opted in",
  no_consent: "No consent recorded",
  opted_out: "Opted out",
};

export function isSmsConsentStatus(value: unknown): value is SmsConsentStatus {
  return value === "opted_in" || value === "no_consent" || value === "opted_out";
}

/** The two ways a number opts in. */
export const SMS_OPT_IN_HOW = `opt in at kygrsolutions.com/sms or text START to ${SMS_BUSINESS_NUMBER}`;
