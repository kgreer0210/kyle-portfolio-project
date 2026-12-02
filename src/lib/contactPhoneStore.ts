import type { SupabaseClient } from "@supabase/supabase-js";
import {
  normalizePhoneNumber,
  validateContactPhones,
  type ContactPhoneEntry,
  type ContactPhoneNumber,
  type ContactPhoneValidation,
} from "@/lib/contactPhones";

export interface StoredContactPhone {
  id: string;
  contactName: string;
  phoneE164: string;
}

type PhoneRow = { id: string; organization_id: string; contact_name: string; phone_e164: string };

const DUPLICATE_MESSAGE =
  "One of these numbers was just saved to another client. A number can match only one contact.";

/** Read a request body's `contactPhones` list; null when it is malformed. */
export function parseContactPhoneEntries(value: unknown): ContactPhoneEntry[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) return null;
  const entries: ContactPhoneEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { contactName, phone } = item as Record<string, unknown>;
    if (typeof contactName !== "string" || typeof phone !== "string") return null;
    entries.push({ contactName, phone });
  }
  return entries;
}

/**
 * Validate entries against every stored number. Use `organizationId: null`
 * for a client that does not exist yet.
 */
export async function checkContactPhones(
  supabase: SupabaseClient,
  organizationId: string | null,
  entries: ContactPhoneEntry[],
): Promise<ContactPhoneValidation> {
  const candidates = [
    ...new Set(
      entries
        .map((entry) => normalizePhoneNumber(entry.phone))
        .filter((phone): phone is string => Boolean(phone)),
    ),
  ];

  let takenNumbers: Array<{ phoneE164: string; organizationId: string }> = [];
  if (candidates.length > 0) {
    const { data, error } = await supabase
      .from("contact_phone_numbers")
      .select("phone_e164, organization_id")
      .in("phone_e164", candidates);
    if (error) throw new Error(`Unable to check phone numbers: ${error.message}`);
    takenNumbers = ((data || []) as Array<Pick<PhoneRow, "phone_e164" | "organization_id">>).map(
      (row) => ({ phoneE164: row.phone_e164, organizationId: row.organization_id }),
    );
  }

  return validateContactPhones({
    organizationId: organizationId ?? "",
    entries,
    takenNumbers,
  });
}

/**
 * Make the organization's saved numbers exactly `numbers`: removed numbers are
 * deleted, kept ones get their contact name updated, new ones are inserted
 * (and returned as `added`, for the welcome text).
 * The database unique constraint is the final guard against a race.
 */
export async function replaceContactPhones(
  supabase: SupabaseClient,
  organizationId: string,
  numbers: ContactPhoneNumber[],
): Promise<{ ok: true; added: string[] } | { ok: false; error: string; conflict: boolean }> {
  const { data: existingRows, error: loadError } = await supabase
    .from("contact_phone_numbers")
    .select("id, organization_id, contact_name, phone_e164")
    .eq("organization_id", organizationId);
  if (loadError) return { ok: false, error: "Unable to load the saved numbers.", conflict: false };

  const existing = (existingRows || []) as PhoneRow[];
  const wanted = new Map(numbers.map((number) => [number.phoneE164, number]));
  const removedIds = existing
    .filter((row) => !wanted.has(row.phone_e164))
    .map((row) => row.id);

  if (removedIds.length > 0) {
    const { error } = await supabase
      .from("contact_phone_numbers")
      .delete()
      .in("id", removedIds);
    if (error) return { ok: false, error: "Unable to remove phone numbers.", conflict: false };
  }

  const existingByPhone = new Map(existing.map((row) => [row.phone_e164, row]));
  for (const number of numbers) {
    const row = existingByPhone.get(number.phoneE164);
    if (row && row.contact_name !== number.contactName) {
      const { error } = await supabase
        .from("contact_phone_numbers")
        .update({ contact_name: number.contactName })
        .eq("id", row.id);
      if (error) return { ok: false, error: "Unable to update a phone number.", conflict: false };
    }
  }

  const inserts = numbers
    .filter((number) => !existingByPhone.has(number.phoneE164))
    .map((number) => ({
      organization_id: organizationId,
      contact_name: number.contactName,
      phone_e164: number.phoneE164,
    }));
  if (inserts.length > 0) {
    const { error } = await supabase.from("contact_phone_numbers").insert(inserts);
    if (error) {
      const conflict = error.code === "23505";
      return {
        ok: false,
        error: conflict ? DUPLICATE_MESSAGE : "Unable to save phone numbers.",
        conflict,
      };
    }
  }

  return { ok: true, added: inserts.map((row) => row.phone_e164) };
}

export async function listContactPhones(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<StoredContactPhone[]> {
  const { data, error } = await supabase
    .from("contact_phone_numbers")
    .select("id, organization_id, contact_name, phone_e164")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`Unable to load phone numbers: ${error.message}`);
  return ((data || []) as PhoneRow[]).map((row) => ({
    id: row.id,
    contactName: row.contact_name,
    phoneE164: row.phone_e164,
  }));
}
