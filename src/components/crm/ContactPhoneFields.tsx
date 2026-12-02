"use client";

import { useId } from "react";

export interface ContactPhoneRow {
  key: string;
  contactName: string;
  phone: string;
  /** Whether the desk may text this number (welcome text included). */
  textingEnabled: boolean;
}

/** A save error about one row's field, as the phones routes return it. */
export interface ContactPhoneFieldError {
  index: number;
  field: "contactName" | "phone";
  message: string;
}

interface ContactPhoneFieldsProps {
  rows: ContactPhoneRow[];
  onChange: (rows: ContactPhoneRow[]) => void;
  /** Prefills the contact name of a newly added number. */
  defaultContactName?: string;
  /** Lock every control, e.g. while a save is pending. */
  disabled?: boolean;
  /** Errors from the last save, marked on the fields they are about. */
  fieldErrors?: ContactPhoneFieldError[];
}

const inputClass =
  "w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3 text-sm";

let rowCounter = 0;

export function newContactPhoneRow(
  contactName = "",
  phone = "",
  textingEnabled = true,
): ContactPhoneRow {
  rowCounter += 1;
  return { key: `phone-${rowCounter}`, contactName, phone, textingEnabled };
}

/** The rows as the phones routes expect them. */
export function contactPhoneEntries(rows: ContactPhoneRow[]) {
  return rows.map(({ contactName, phone, textingEnabled }) => ({
    contactName,
    phone,
    textingEnabled,
  }));
}

/** Editable list of contact mobile numbers (add, edit, remove). */
export default function ContactPhoneFields({
  rows,
  onChange,
  defaultContactName = "",
  disabled = false,
  fieldErrors = [],
}: ContactPhoneFieldsProps) {
  const idPrefix = useId();

  function update<F extends "contactName" | "phone" | "textingEnabled">(
    key: string,
    field: F,
    value: ContactPhoneRow[F],
  ) {
    onChange(rows.map((row) => (row.key === key ? { ...row, [field]: value } : row)));
  }

  function errorFor(index: number, field: ContactPhoneFieldError["field"]) {
    return fieldErrors.find((error) => error.index === index && error.field === field);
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
        const textingId = `${idPrefix}-texting-${index}`;
        const nameError = errorFor(index, "contactName");
        const phoneError = errorFor(index, "phone");
        return (
          <div
            key={row.key}
            className="grid gap-3 rounded-lg border border-penn-blue bg-rich-black/40 p-3 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end"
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
                disabled={disabled}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? `${nameId}-error` : undefined}
              />
              {nameError ? (
                <p id={`${nameId}-error`} className="text-xs text-red-200">
                  {nameError.message}
                </p>
              ) : null}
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
                disabled={disabled}
                aria-invalid={phoneError ? true : undefined}
                aria-describedby={phoneError ? `${phoneId}-error` : undefined}
              />
              {phoneError ? (
                <p id={`${phoneId}-error`} className="text-xs text-red-200">
                  {phoneError.message}
                </p>
              ) : null}
            </div>
            <div className="flex items-center gap-2 sm:pb-3">
              <input
                id={textingId}
                type="checkbox"
                checked={row.textingEnabled}
                onChange={(event) => update(row.key, "textingEnabled", event.target.checked)}
                disabled={disabled}
                className="h-4 w-4 accent-blue-ncs"
              />
              <label htmlFor={textingId} className="text-xs font-medium text-text-secondary">
                Texting on
              </label>
            </div>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange(rows.filter((item) => item.key !== row.key))}
              className="rounded-full border border-penn-blue px-4 py-2 text-sm text-text-secondary transition hover:border-red-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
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
        disabled={disabled}
        className="rounded-full border border-penn-blue px-4 py-2 text-sm font-semibold text-text-primary transition hover:border-blue-ncs disabled:cursor-not-allowed disabled:opacity-60"
      >
        + Add mobile number
      </button>
    </div>
  );
}
