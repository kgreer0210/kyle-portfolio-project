"use client";

import { useState, type ChangeEvent, type FormEvent } from "react";
import {
  SMS_CHECKED_MESSAGE,
  SMS_CONSENT_STATEMENT,
  SMS_CONSENT_VERSION,
  SMS_STALE_CONSENT_MESSAGE,
  SMS_SUBMITTED_MESSAGE,
  SMS_UNCHECKED_MESSAGE,
  type SmsFormNotice,
} from "@/data/smsConsent";
import {
  MAX_NAME_LENGTH,
  normalizeUsMobileNumber,
  type SmsConsentFieldErrors,
} from "@/lib/smsConsent";

/** The success statuses /api/sms-consent returns in its JSON body. */
type DoneStatus = "checked" | "unchecked";
type ErrorNotice = Exclude<SmsFormNotice, "submitted">;

const DONE_MESSAGES: Record<DoneStatus, string> = {
  checked: SMS_CHECKED_MESSAGE,
  unchecked: SMS_UNCHECKED_MESSAGE,
};

const ERROR_MESSAGES: Record<ErrorNotice, string> = {
  stale: SMS_STALE_CONSENT_MESSAGE,
  invalid: "Please enter your name and a valid US mobile number.",
  "rate-limited": "Too many requests. Please try again in a few minutes.",
  error: "An unexpected error occurred. Please try again later.",
};

const INPUT_CLASS =
  "w-full px-4 py-3 rounded-lg bg-rich-black text-text-primary border border-penn-blue focus:border-blue-ncs focus:outline-none transition-colors duration-300 text-base disabled:opacity-50";
const LABEL_CLASS =
  "block text-text-primary mb-2 font-medium text-sm sm:text-base";

type Result =
  | { kind: "done"; message: string }
  | { kind: "error"; message: string }
  | null;

function isDoneStatus(status: unknown): status is DoneStatus {
  return (
    typeof status === "string" && Object.prototype.hasOwnProperty.call(DONE_MESSAGES, status)
  );
}

function resultFromNotice(notice: SmsFormNotice | undefined): Result {
  if (!notice) return null;
  if (notice === "submitted") return { kind: "done", message: SMS_SUBMITTED_MESSAGE };
  return { kind: "error", message: ERROR_MESSAGES[notice] };
}

function validate(name: string, phone: string): SmsConsentFieldErrors {
  const errors: SmsConsentFieldErrors = {};
  if (!name.trim()) errors.name = "Name is required";
  else if (name.trim().length > MAX_NAME_LENGTH)
    errors.name = `Name must be ${MAX_NAME_LENGTH} characters or fewer`;
  if (!phone.trim()) errors.phone = "Mobile number is required";
  else if (!normalizeUsMobileNumber(phone))
    errors.phone = "Enter a valid US mobile number, like (478) 555-0123";
  return errors;
}

/**
 * The public SMS opt-in form. The consent box starts unchecked and is never
 * required: the form submits either way, and the server records whether it
 * was checked. Both paths submit the consent version shown; the server owns
 * the stored page URL.
 * Without JavaScript the form posts to the same route, which redirects back
 * to a plain /sms; the page passes the one-time notice in as initialNotice.
 */
export default function SmsOptInForm({
  initialNotice,
}: {
  initialNotice?: SmsFormNotice;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState(""); // Honeypot
  const [errors, setErrors] = useState<SmsConsentFieldErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<Result>(() =>
    resultFromNotice(initialNotice),
  );

  if (result?.kind === "done") {
    return (
      <div
        role="status"
        className="p-5 rounded-lg bg-green-900/30 border border-green-500 text-green-100"
      >
        <p className="font-semibold">{result.message}</p>
      </div>
    );
  }

  const clearError = (field: keyof SmsConsentFieldErrors) => {
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: undefined }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setResult(null);

    const fieldErrors = validate(name, phone);
    setErrors(fieldErrors);
    if (fieldErrors.name || fieldErrors.phone) return;

    setIsSubmitting(true);
    try {
      const response = await fetch("/api/sms-consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          phone,
          consent,
          website,
          consentVersion: SMS_CONSENT_VERSION,
        }),
      });
      const data = (await response.json()) as {
        status?: string;
        error?: string;
        errors?: SmsConsentFieldErrors;
      };

      if (!response.ok) {
        if (data.errors) setErrors(data.errors);
        setResult({
          kind: "error",
          message: data.error ?? ERROR_MESSAGES.error,
        });
        return;
      }

      // Only an explicit success status counts. Any other 2xx body (a proxy
      // page, an empty object) gets the generic error, never a confirmation.
      if (!isDoneStatus(data.status)) {
        setResult({ kind: "error", message: ERROR_MESSAGES.error });
        return;
      }
      setResult({ kind: "done", message: DONE_MESSAGES[data.status] });
    } catch {
      setResult({ kind: "error", message: ERROR_MESSAGES.error });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form
      method="post"
      action="/api/sms-consent"
      onSubmit={handleSubmit}
      className="space-y-5 pt-2"
    >
      <div>
        <label htmlFor="sms-name" className={LABEL_CLASS}>
          Name <span className="text-blue-ncs">*</span>
        </label>
        <input
          id="sms-name"
          name="name"
          type="text"
          autoComplete="name"
          required
          maxLength={MAX_NAME_LENGTH}
          value={name}
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            setName(event.target.value);
            clearError("name");
          }}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? "sms-name-error" : undefined}
          className={INPUT_CLASS}
          disabled={isSubmitting}
        />
        {errors.name ? (
          <p id="sms-name-error" className="mt-1 text-sm text-red-400">
            {errors.name}
          </p>
        ) : null}
      </div>

      <div>
        <label htmlFor="sms-phone" className={LABEL_CLASS}>
          Mobile number <span className="text-blue-ncs">*</span>
        </label>
        <input
          id="sms-phone"
          name="phone"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          required
          // Basic US shape for browsers without JavaScript; the server checks
          // the real number.
          pattern="^\+?1?[\s.\-]?\(?[2-9]\d{2}\)?[\s.\-]?[2-9]\d{2}[\s.\-]?\d{4}$"
          title="A US mobile number, like (478) 555-0123"
          placeholder="(478) 555-0123"
          value={phone}
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            setPhone(event.target.value);
            clearError("phone");
          }}
          aria-invalid={errors.phone ? true : undefined}
          aria-describedby={errors.phone ? "sms-phone-error" : undefined}
          className={INPUT_CLASS}
          disabled={isSubmitting}
        />
        {errors.phone ? (
          <p id="sms-phone-error" className="mt-1 text-sm text-red-400">
            {errors.phone}
          </p>
        ) : null}
      </div>

      {/* Sent by the no-JavaScript post too; the fetch path sends its own. */}
      <input type="hidden" name="consentVersion" value={SMS_CONSENT_VERSION} />

      {/* Honeypot: hidden from people, filled only by bots. */}
      <div className="hidden" aria-hidden="true">
        <label htmlFor="sms-website">Website</label>
        <input
          id="sms-website"
          name="website"
          type="text"
          tabIndex={-1}
          autoComplete="off"
          value={website}
          onChange={(event) => setWebsite(event.target.value)}
        />
      </div>

      {/* Compliance: unchecked by default, never required, not bundled. */}
      <div className="flex items-start gap-3">
        <input
          id="sms-consent"
          name="consent"
          type="checkbox"
          value="yes"
          checked={consent}
          onChange={(event) => setConsent(event.target.checked)}
          className="mt-1 h-5 w-5 shrink-0 accent-blue-ncs"
          disabled={isSubmitting}
        />
        <label htmlFor="sms-consent" className="text-sm text-text-secondary">
          {SMS_CONSENT_STATEMENT}{" "}
          <a href="/terms#sms-terms" target="_blank" rel="noopener noreferrer">
            Terms
          </a>{" "}
          ·{" "}
          <a href="/privacy" target="_blank" rel="noopener noreferrer">
            Privacy Policy
          </a>
        </label>
      </div>

      {result?.kind === "error" ? (
        <p
          role="alert"
          className="p-4 rounded-lg bg-red-900/30 border border-red-500 text-red-200"
        >
          {result.message}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={isSubmitting}
        className="btn-primary px-8 py-3 rounded-lg font-medium text-base hover:bg-lapis-lazuli transition-[background-color,box-shadow] duration-300 shadow-lg hover:shadow-xl disabled:opacity-50 disabled:cursor-not-allowed w-full sm:w-auto min-h-11"
      >
        Submit
      </button>
    </form>
  );
}
