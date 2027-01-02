"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import ContactPhoneFields, {
  contactPhoneEntries,
  type ContactPhoneFieldError,
  type ContactPhoneRow,
} from "@/components/crm/ContactPhoneFields";
import { SMS_OPT_IN_HOW } from "@/lib/smsConsentStatus";

const inputClass =
  "w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3";

/**
 * Create a client record: contact details and mobile numbers. No
 * portal invite is sent; that is an optional action on the client record.
 */
export default function CreateClientForm() {
  const router = useRouter();
  const [organizationName, setOrganizationName] = useState("");
  const [primaryContactName, setPrimaryContactName] = useState("");
  const [primaryContactEmail, setPrimaryContactEmail] = useState("");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [notes, setNotes] = useState("");
  const [phoneRows, setPhoneRows] = useState<ContactPhoneRow[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [phoneErrors, setPhoneErrors] = useState<ContactPhoneFieldError[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsSubmitting(true);
    setErrors([]);
    setPhoneErrors([]);

    try {
      const response = await fetch("/api/admin/clients", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          organizationName,
          primaryContactName,
          primaryContactEmail,
          websiteUrl,
          notes,
          contactPhones: contactPhoneEntries(phoneRows),
        }),
      });

      const payload = (await response.json()) as {
        error?: string;
        errors?: string[];
        fieldErrors?: ContactPhoneFieldError[];
        organizationId?: string;
      };

      if (!payload.organizationId) {
        setErrors(payload.errors?.length ? payload.errors : [payload.error || "Unable to create client."]);
        setPhoneErrors(payload.fieldErrors ?? []);
        setIsSubmitting(false);
        return;
      }

      // 207: the client exists but its numbers could not be saved. Go to the
      // record anyway so the admin can fix them there.
      router.push(`/admin/clients/${payload.organizationId}`);
      router.refresh();
    } catch (submitError) {
      setErrors([
        submitError instanceof Error
          ? submitError.message
          : "Unable to create client.",
      ]);
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="new-client-org" className="text-sm font-medium text-text-primary">
            Organization name
          </label>
          <input
            id="new-client-org"
            value={organizationName}
            onChange={(event) => setOrganizationName(event.target.value)}
            className={inputClass}
            required
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="new-client-website" className="text-sm font-medium text-text-primary">
            Website (optional)
          </label>
          <input
            id="new-client-website"
            value={websiteUrl}
            onChange={(event) => setWebsiteUrl(event.target.value)}
            className={inputClass}
            placeholder="https://"
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="new-client-contact" className="text-sm font-medium text-text-primary">
            Primary contact name
          </label>
          <input
            id="new-client-contact"
            value={primaryContactName}
            onChange={(event) => setPrimaryContactName(event.target.value)}
            className={inputClass}
            required
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="new-client-email" className="text-sm font-medium text-text-primary">
            Primary contact email
          </label>
          <input
            id="new-client-email"
            type="email"
            value={primaryContactEmail}
            onChange={(event) => setPrimaryContactEmail(event.target.value)}
            className={inputClass}
            required
          />
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor="new-client-notes" className="text-sm font-medium text-text-primary">
          Notes
        </label>
        <textarea
          id="new-client-notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          rows={4}
          className={inputClass}
          placeholder="Optional internal context for this client."
        />
      </div>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium text-text-primary">
          Mobile numbers (optional)
        </legend>
        <p className="text-sm text-text-secondary">
          Texts from these numbers match this client. A number can belong to
          only one client.
        </p>
        <p className="text-sm text-text-secondary">
          A number gets the welcome text only if it has recorded SMS consent.
          The client can {SMS_OPT_IN_HOW}. If they opt in later, send it from
          the client record.
        </p>
        <ContactPhoneFields
          rows={phoneRows}
          onChange={setPhoneRows}
          defaultContactName={primaryContactName}
          disabled={isSubmitting}
          fieldErrors={phoneErrors}
        />
      </fieldset>

      <p className="text-sm text-text-secondary">
        No portal invite is sent. You can send one from the client record if
        they want history and status.
      </p>

      {errors.length > 0 ? (
        <ul
          role="alert"
          className="space-y-1 rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          {errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      ) : null}

      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded-full bg-blue-ncs px-6 py-3 font-semibold text-white transition hover:bg-lapis-lazuli disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isSubmitting ? "Creating client..." : "Create client"}
      </button>
    </form>
  );
}
