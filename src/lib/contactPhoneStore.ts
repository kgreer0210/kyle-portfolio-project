import type { SupabaseClient } from "@supabase/supabase-js";
import {
  normalizePhoneNumber,
  validateContactPhones,
  type ContactPhoneEntry,
  type ContactPhoneNumber,
  type ContactPhoneValidation,
} from "@/lib/contactPhones";
import { safeOperationError } from "@/lib/safeError";

export interface StoredContactPhone {
  id: string;
  contactName: string;
  phoneE164: string;
  textingEnabled: boolean;
}

type PhoneRow = {
  id: string;
  organization_id: string;
  contact_name: string;
  phone_e164: string;
  texting_enabled: boolean;
};

const DUPLICATE_MESSAGE =
  "One of these numbers was just saved to another client. A number can match only one contact.";

/** Read a request body's `contactPhones` list; null when it is malformed. */
export function parseContactPhoneEntries(value: unknown): ContactPhoneEntry[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) return null;
  const entries: ContactPhoneEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { contactName, phone, textingEnabled } = item as Record<string, unknown>;
    if (typeof contactName !== "string" || typeof phone !== "string") return null;
    if (textingEnabled !== undefined && typeof textingEnabled !== "boolean") return null;
    entries.push({ contactName, phone, textingEnabled: textingEnabled !== false });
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
    if (error) throw safeOperationError("check phone numbers", error);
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
 * Make the organization's saved numbers exactly `numbers`, in one database
 * transaction (`replace_contact_phones`): removed numbers are deleted, kept
 * ones get their name and texting switch updated, new ones are inserted. Any
 * failure rolls back the whole save, and saves for one client are
 * serialized. `welcome` lists the numbers due a welcome text: new ones with
 * texting on, and saved ones whose texting was just turned on.
 */
/** The save would pull a number out from under a text being sent to it. */
export const TEXT_IN_FLIGHT_MESSAGE =
  "A text to one of these numbers is being sent right now. Save again in a moment.";

/** Another save kept changing the client's numbers while this one ran. */
export const NUMBERS_CHANGED_MESSAGE =
  "These numbers were changed by another save just now. Save again in a moment.";

/** Saves tried in a row when another save changed the numbers meanwhile (40001). */
const SAVE_ATTEMPTS = 3;

export async function replaceContactPhones(
  supabase: SupabaseClient,
  organizationId: string,
  numbers: ContactPhoneNumber[],
): Promise<{ ok: true; welcome: string[] } | { ok: false; error: string; conflict: boolean }> {
  let data: unknown = null;
  let error: { code?: string } | null = null;
  for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
    ({ data, error } = await supabase.rpc("replace_contact_phones", {
      p_organization_id: organizationId,
      p_numbers: numbers.map((number) => ({
        contact_name: number.contactName,
        phone_e164: number.phoneE164,
        texting_enabled: number.textingEnabled,
      })),
    }));
    // 40001: a save that committed meanwhile added a number this one
    // didn't lock. Nothing was written; save again, reading them afresh.
    if (error?.code !== "40001") break;
  }
  if (error) {
    if (error.code === "40001") return { ok: false, error: NUMBERS_CHANGED_MESSAGE, conflict: true };
    // 55006: a text to one of the numbers this save removes or turns off
    // is being sent right now (its reservation in outbound_client_texts).
    if (error.code === "55006") return { ok: false, error: TEXT_IN_FLIGHT_MESSAGE, conflict: true };
    const conflict = error.code === "23505";
    return {
      ok: false,
      error: conflict ? DUPLICATE_MESSAGE : "Unable to save phone numbers.",
      conflict,
    };
  }
  return {
    ok: true,
    welcome: ((data || []) as Array<{ welcome_phone: string }>).map((row) => row.welcome_phone),
  };
}

export async function listContactPhones(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<StoredContactPhone[]> {
  const { data, error } = await supabase
    .from("contact_phone_numbers")
    .select("id, organization_id, contact_name, phone_e164, texting_enabled")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: true });
  if (error) throw safeOperationError("load phone numbers", error);
  return ((data || []) as PhoneRow[]).map((row) => ({
    id: row.id,
    contactName: row.contact_name,
    phoneE164: row.phone_e164,
    textingEnabled: row.texting_enabled !== false,
  }));
}
