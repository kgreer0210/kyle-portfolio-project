"use client";

import { useId } from "react";

export interface ContactPhoneRow {
  key: string;
  contactName: string;
  phone: string;
}

interface ContactPhoneFieldsProps {
  rows: ContactPhoneRow[];
  onChange: (rows: ContactPhoneRow[]) => void;
  /** Prefills the contact name of a newly added number. */
  defaultContactName?: string;
}

const inputClass =
  "w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3 text-sm";

let rowCounter = 0;

export function newContactPhoneRow(contactName = "", phone = ""): ContactPhoneRow {
  rowCounter += 1;
  return { key: `phone-${rowCounter}`, contactName, phone };
}

/** Editable list of contact mobile numbers (add, edit, remove). */
export default function ContactPhoneFields({
  rows,
  onChange,
  defaultContactName = "",
}: ContactPhoneFieldsProps) {
  const idPrefix = useId();

  function update(key: string, field: "contactName" | "phone", value: string) {
    onChange(rows.map((row) => (row.key === key ? { ...row, [field]: value } : row)));
  }

  return (
    <div className="space-y-3">
      {rows.length === 0 ? (
        <p className="text-sm text-text-secondary">No mobile numbers saved.</p>
      ) : null}
      {rows.map((row, index) => {
        // Index-based ids stay identical between server and client render.
        const nameId = `${idPrefix}-name-${index}`;
        const phoneId = `${idPrefix}-phone-${index}`;
        return (
          <div
            key={row.key}
            className="grid gap-3 rounded-lg border border-penn-blue bg-rich-black/40 p-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
          >
            <div className="space-y-1">
              <label htmlFor={nameId} className="text-xs font-medium text-text-secondary">
                Contact name
              </label>
              <input
                id={nameId}
                value={row.contactName}
                onChange={(event) => update(row.key, "contactName", event.target.value)}
                className={inputClass}
                autoComplete="off"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={phoneId} className="text-xs font-medium text-text-secondary">
                Mobile number
              </label>
              <input
                id={phoneId}
                type="tel"
                inputMode="tel"
                value={row.phone}
                onChange={(event) => update(row.key, "phone", event.target.value)}
                className={inputClass}
                placeholder="(478) 555-0142"
                autoComplete="off"
              />
            </div>
            <button
              type="button"
              onClick={() => onChange(rows.filter((item) => item.key !== row.key))}
              className="rounded-full border border-penn-blue px-4 py-2 text-sm text-text-secondary transition hover:border-red-400 hover:text-white"
              aria-label={`Remove number ${index + 1}`}
            >
              Remove
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => onChange([...rows, newContactPhoneRow(defaultContactName)])}
        className="rounded-full border border-penn-blue px-4 py-2 text-sm font-semibold text-text-primary transition hover:border-blue-ncs"
      >
        + Add mobile number
      </button>
    </div>
  );
}
