"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import ContactPhoneFields, {
  contactPhoneEntries,
  newContactPhoneRow,
  type ContactPhoneFieldError,
  type ContactPhoneRow,
} from "@/components/crm/ContactPhoneFields";
import { SMS_BUSINESS_NUMBER } from "@/data/contact";
import { formatUsPhone } from "@/lib/chatContact";
import {
  SMS_OPT_IN_HOW,
  smsConsentStatusLabels,
  type SmsConsentStatus,
} from "@/lib/smsConsentStatus";

interface ContactPhonesFormProps {
  organizationId: string;
  defaultContactName?: string;
  initialPhones: SavedPhone[];
  /**
   * Each saved number's SMS consent, read on the server. Kept apart from
   * `initialPhones` so a refresh updates it. Null when it couldn't be read.
   */
  consentStatuses?: Record<string, SmsConsentStatus> | null;
}

const consentClasses: Record<SmsConsentStatus, string> = {
  opted_in: "border-emerald-400/40 bg-emerald-400/10 text-emerald-200",
  no_consent: "border-amber-400/40 bg-amber-400/10 text-amber-200",
  opted_out: "border-red-500/40 bg-red-500/10 text-red-200",
};

const consentHelp: Record<SmsConsentStatus, string | null> = {
  opted_in: null,
  no_consent: `No welcome text without SMS consent. The client can ${SMS_OPT_IN_HOW}. Then use Resend welcome text.`,
  opted_out: `This number texted STOP. Only texting START to ${SMS_BUSINESS_NUMBER} opts it back in.`,
};

interface SavedPhone {
  contactName: string;
  phoneE164: string;
  textingEnabled: boolean;
}

function rowsFrom(phones: SavedPhone[]) {
  return phones.map((phone) =>
    newContactPhoneRow(phone.contactName, formatUsPhone(phone.phoneE164), phone.textingEnabled),
  );
}

/**
 * Edit a client's saved contact mobile numbers on the client record. Saving a
 * new number with texting on and recorded SMS consent sends it the welcome
 * text; Kyle can resend it per number, next to its consent status. The fields are locked while a save is pending, so the saved
 * list it returns never discards newer edits.
 */
export default function ContactPhonesForm({
  organizationId,
  defaultContactName,
  initialPhones,
  consentStatuses,
}: ContactPhonesFormProps) {
  const router = useRouter();
  const [rows, setRows] = useState<ContactPhoneRow[]>(() => rowsFrom(initialPhones));
  const [errors, setErrors] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<ContactPhoneFieldError[]>([]);
  const [message, setMessage] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [savedPhones, setSavedPhones] = useState(initialPhones);
  const [resending, setResending] = useState<string | null>(null);
  const [welcomeMessage, setWelcomeMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  async function resendWelcome(phoneE164: string) {
    setResending(phoneE164);
    setWelcomeMessage(null);
    try {
      const response = await fetch(`/api/admin/clients/${organizationId}/phones/welcome`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phoneE164 }),
      });
      const payload = (await response.json()) as {
        status?: string;
        message?: string;
        error?: string;
      };
      setWelcomeMessage({
        ok: response.ok && payload.status === "sent",
        text: `${formatUsPhone(phoneE164)}: ${payload.message || payload.error || "Unable to send the welcome text."}`,
      });
      // Consent may have changed since the page loaded.
      router.refresh();
    } catch {
      setWelcomeMessage({ ok: false, text: "Unable to send the welcome text." });
    } finally {
      setResending(null);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsSaving(true);
    setErrors([]);
    setFieldErrors([]);
    setMessage("");

    try {
      const response = await fetch(`/api/admin/clients/${organizationId}/phones`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactPhones: contactPhoneEntries(rows),
        }),
      });
      const payload = (await response.json()) as {
        error?: string;
        errors?: string[];
        fieldErrors?: ContactPhoneFieldError[];
        contactPhones?: SavedPhone[];
      };

      if (!response.ok || !payload.contactPhones) {
        setErrors(payload.errors?.length ? payload.errors : [payload.error || "Unable to save phone numbers."]);
        setFieldErrors(payload.fieldErrors ?? []);
        return;
      }

      setRows(rowsFrom(payload.contactPhones));
      setSavedPhones(payload.contactPhones);
      setMessage("Mobile numbers saved. New numbers with texting on and recorded SMS consent get the welcome text.");
      router.refresh();
    } catch {
      setErrors(["Unable to save phone numbers."]);
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <ContactPhoneFields
        rows={rows}
        onChange={(next) => {
          setRows(next);
          setMessage("");
        }}
        defaultContactName={defaultContactName}
        disabled={isSaving}
        fieldErrors={fieldErrors}
      />
      {errors.length > 0 ? (
        <ul
          role="alert"
          className="space-y-1 rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      ) : null}
      {message ? (
        <p role="status" className="text-sm text-emerald-300">
          {message}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={isSaving}
        className="rounded-full bg-blue-ncs px-5 py-2 text-sm font-semibold text-white transition hover:bg-lapis-lazuli disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isSaving ? "Saving..." : "Save mobile numbers"}
      </button>
      {savedPhones.length > 0 ? (
        <div className="space-y-2 border-t border-penn-blue pt-4">
          <p className="text-xs font-medium text-text-secondary">SMS consent and welcome text</p>
          <ul className="space-y-3">
            {savedPhones.map((phone) => {
              const consent = consentStatuses?.[phone.phoneE164];
              const help = consent ? consentHelp[consent] : null;
              return (
                <li
                  key={phone.phoneE164}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm text-text-secondary"
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 break-words">
                      {phone.contactName} · {formatUsPhone(phone.phoneE164)}
                    </span>
                    <span
                      className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium ${
                        consent ? consentClasses[consent] : "border-penn-blue text-text-secondary"
                      }`}
                    >
                      {consent
                        ? smsConsentStatusLabels[consent]
                        : consentStatuses
                          ? "Checking SMS consent..."
                          : "SMS consent unavailable"}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => resendWelcome(phone.phoneE164)}
                    disabled={resending !== null}
                    className="rounded-full border border-penn-blue px-3 py-1 text-xs font-semibold text-white transition hover:border-blue-ncs disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {resending === phone.phoneE164 ? "Sending..." : "Resend welcome text"}
                  </button>
                  {help ? <p className="basis-full text-xs leading-5">{help}</p> : null}
                </li>
              );
            })}
          </ul>
          {welcomeMessage ? (
            <p
              role="status"
              className={`text-sm ${welcomeMessage.ok ? "text-emerald-300" : "text-amber-200"}`}
            >
              {welcomeMessage.text}
            </p>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
