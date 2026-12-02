import { describe, expect, it } from "vitest";
import { buildSmsConsentEmail, type SmsConsentEmailData } from "@/lib/notifications";
import { SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "@/data/smsConsent";

const base: SmsConsentEmailData = {
  name: "Pat <Client>",
  phoneE164: "+14785550123",
  consent: true,
  effectiveStatus: "opted-in",
  consentText: SMS_CONSENT_TEXT,
  consentVersion: SMS_CONSENT_VERSION,
  submittedAt: "2026-12-02T15:04:05.000Z",
  ipAddress: "203.0.113.9",
  userAgent: "TestBrowser/1.0",
  pageUrl: "https://www.kygrsolutions.com/sms",
};

describe("buildSmsConsentEmail", () => {
  it("includes the exact checkbox wording shown, not only its version", () => {
    const { text, html } = buildSmsConsentEmail(base);
    expect(text).toContain(`Checkbox wording shown: ${SMS_CONSENT_TEXT}`);
    expect(text).toContain(`Consent version: ${SMS_CONSENT_VERSION}`);
    expect(html).toContain("Pat &lt;Client&gt;");
    expect(html).toContain("Message &amp; data rates may apply.");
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
