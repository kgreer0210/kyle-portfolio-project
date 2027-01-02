/**
 * Reads a number's SMS consent status from `sms_consents`. Server-only and
 * admin-only: call it with the service role, after an admin check.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { SafeOperationError, safeOperationError } from "@/lib/safeError";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { isSmsConsentStatus, type SmsConsentStatus } from "@/lib/smsConsentStatus";

/** Throws on a failed lookup or an answer it doesn't know. */
export async function readSmsConsentStatus(
  supabase: SupabaseClient,
  phoneE164: string,
): Promise<SmsConsentStatus> {
  const { data, error } = await supabase.rpc("sms_consent_status", { p_phone_e164: phoneE164 });
  if (error) throw safeOperationError("getSmsConsentStatus", error);
  if (!isSmsConsentStatus(data)) throw new SafeOperationError("getSmsConsentStatus");
  return data;
}

/** Each number's status, by number, for the admin client record. */
export async function loadSmsConsentStatuses(
  phones: string[],
): Promise<Record<string, SmsConsentStatus>> {
  if (phones.length === 0) return {};
  const supabase = createAdminSupabaseClient();
  return Object.fromEntries(
    await Promise.all(
      phones.map(async (phone) => [phone, await readSmsConsentStatus(supabase, phone)] as const),
    ),
  );
}
