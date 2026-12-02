"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import ContactPhoneFields, {
  newContactPhoneRow,
  type ContactPhoneRow,
} from "@/components/crm/ContactPhoneFields";
import { formatUsPhone } from "@/lib/chatContact";

interface ContactPhonesFormProps {
  organizationId: string;
  defaultContactName?: string;
  initialPhones: Array<{ contactName: string; phoneE164: string }>;
}

/** Edit a client's saved contact mobile numbers on the client record. */
export default function ContactPhonesForm({
  organizationId,
  defaultContactName,
  initialPhones,
}: ContactPhonesFormProps) {
  const router = useRouter();
  const [rows, setRows] = useState<ContactPhoneRow[]>(() =>
    initialPhones.map((phone) =>
      newContactPhoneRow(phone.contactName, formatUsPhone(phone.phoneE164)),
    ),
  );
  const [errors, setErrors] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsSaving(true);
    setErrors([]);
    setMessage("");

    try {
      const response = await fetch(`/api/admin/clients/${organizationId}/phones`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactPhones: rows.map(({ contactName, phone }) => ({ contactName, phone })),
        }),
      });
      const payload = (await response.json()) as {
        error?: string;
        errors?: string[];
        contactPhones?: Array<{ contactName: string; phoneE164: string }>;
      };

      if (!response.ok || !payload.contactPhones) {
        setErrors(payload.errors?.length ? payload.errors : [payload.error || "Unable to save phone numbers."]);
        return;
      }

      setRows(
        payload.contactPhones.map((phone) =>
          newContactPhoneRow(phone.contactName, formatUsPhone(phone.phoneE164)),
        ),
      );
      setMessage("Mobile numbers saved.");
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
    </form>
  );
}
