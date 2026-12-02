import { describe, expect, it } from "vitest";
import { buildSmsConsentEmail, type SmsConsentEmailData } from "@/lib/notifications";
import { SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "@/data/smsConsent";

const base: SmsConsentEmailData = {
  name: "Pat <Client>",
  consent: true,
  effectiveStatus: "opted-in",
  consentVersion: SMS_CONSENT_VERSION,
  recordId: "8f14e45f-ceea-467f-a8f5-1a2b3c4d5e6f",
};

describe("buildSmsConsentEmail", () => {
  it("is a notice: name, box, status, version, and row id, pointing to Supabase", () => {
    const { text, html } = buildSmsConsentEmail(base);
    expect(text).toContain("Name: Pat <Client>");
    expect(text).toContain(`Consent version: ${SMS_CONSENT_VERSION}`);
    expect(text).toContain("Record id: 8f14e45f-ceea-467f-a8f5-1a2b3c4d5e6f");
    expect(text).toContain("The full record");
    expect(text).toContain("is in Supabase: sms_consents, by this record id.");
    expect(html).toContain("Pat &lt;Client&gt;");
  });

  it("never carries the mobile number or the consent wording", () => {
    const { subject, text, html } = buildSmsConsentEmail(base);
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(/Mobile:|\+1\d{10}|\(\d{3}\) \d{3}-\d{4}/);
      expect(part).not.toContain(SMS_CONSENT_TEXT);
      expect(part).not.toContain("Message &amp; data rates");
      expect(part).not.toContain("Checkbox wording");
    }
  });

  it.each([
    [true, "opted-in", "Box: Checked", "Text status: Opted in", "(opted in)"],
    [
      true,
      "stopped",
      "Box: Checked",
      "Text status: Still opted out by STOP",
      "(still opted out by STOP)",
    ],
    [
      true,
      "unknown",
      "Box: Checked",
      "Text status: Status unknown: the STOP lookup failed",
      "(status unknown)",
    ],
    [false, "not-checked", "Box: Not checked", "Text status: Not opted in", "(box not checked)"],
  ] as const)(
    "separates the box (%s) from the effective status (%s)",
    (consent, effectiveStatus, box, status, subjectTag) => {
      const { subject, text } = buildSmsConsentEmail({ ...base, consent, effectiveStatus });
      expect(text).toContain(box);
      expect(text).toContain(status);
      expect(subject).toBe(`SMS form: Pat <Client> ${subjectTag}`);
      if (effectiveStatus !== "opted-in") expect(text).not.toContain("Text status: Opted in");
    },
  );
});
