/**
 * Contact phone numbers saved during Client setup. Numbers are stored in
 * E.164 and are unique across all clients, so a text to the Business number
 * matches exactly one contact.
 */

import { formatUsPhone } from "@/lib/chatContact";

// Formatting people type around a number. Anything else (letters, "ext") is
// rejected rather than guessed at.
const FORMATTING = /[\s().-]/g;

function isNanpNumber(digits10: string): boolean {
  const area = digits10.slice(0, 3);
  const exchange = digits10.slice(3, 6);
  // NANP area codes and exchanges start with 2-9, and N11 codes are services.
  return (
    /^[2-9]\d\d$/.test(area) &&
    /^[2-9]\d\d$/.test(exchange) &&
    !area.endsWith("11") &&
    !exchange.endsWith("11")
  );
}

/**
 * Normalize a typed phone number to E.164. Numbers without a `+` country code
 * are read as US/NANP. Returns null when the input is not a valid number.
 */
export function normalizePhoneNumber(input: string): string | null {
  const compact = input.trim().replace(FORMATTING, "");
  const match = /^(\+?)(\d+)$/.exec(compact);
  if (!match) return null;

  const [, plus, digits] = match;

  if (plus) {
    if (digits.startsWith("1")) {
      const national = digits.slice(1);
      return national.length === 10 && isNanpNumber(national) ? `+${digits}` : null;
    }
    // E.164: country code 1-9, at most 15 digits in total.
    return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  }

  const national =
    digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return national.length === 10 && isNanpNumber(national) ? `+1${national}` : null;
}

export interface ContactPhoneEntry {
  contactName: string;
  phone: string;
}

export interface ContactPhoneNumber {
  contactName: string;
  phoneE164: string;
}

export interface TakenPhoneNumber {
  phoneE164: string;
  organizationId: string;
}

export type ContactPhoneValidation =
  | { ok: true; numbers: ContactPhoneNumber[] }
  | { ok: false; errors: string[] };

/**
 * Validate the full list of numbers an admin wants saved for one client.
 * `takenNumbers` are numbers already stored (any client); a number saved to
 * this organization may stay, one saved to another client may not.
 */
export function validateContactPhones({
  organizationId,
  entries,
  takenNumbers,
}: {
  organizationId: string;
  entries: ContactPhoneEntry[];
  takenNumbers: TakenPhoneNumber[];
}): ContactPhoneValidation {
  const errors: string[] = [];
  const numbers: ContactPhoneNumber[] = [];
  const seen = new Set<string>();
  const reportedDuplicates = new Set<string>();
  const ownerByNumber = new Map(
    takenNumbers.map((taken) => [taken.phoneE164, taken.organizationId]),
  );

  for (const entry of entries) {
    const contactName = entry.contactName.trim();
    const phoneE164 = normalizePhoneNumber(entry.phone);

    if (!phoneE164) {
      const typed = entry.phone.trim();
      errors.push(
        typed
          ? `"${typed}" for ${contactName || "this contact"} is not a valid mobile number.`
          : `Enter a mobile number for ${contactName || "each contact"}.`,
      );
      continue;
    }

    const display = formatUsPhone(phoneE164);
    if (!contactName) {
      errors.push(`Add a contact name for ${display}.`);
      continue;
    }

    if (seen.has(phoneE164)) {
      if (!reportedDuplicates.has(phoneE164)) {
        errors.push(`${display} is listed more than once.`);
        reportedDuplicates.add(phoneE164);
      }
      continue;
    }
    seen.add(phoneE164);

    const owner = ownerByNumber.get(phoneE164);
    if (owner && owner !== organizationId) {
      errors.push(
        `${display} already belongs to another client. A number can match only one contact.`,
      );
      continue;
    }

    numbers.push({ contactName, phoneE164 });
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, numbers };
}
