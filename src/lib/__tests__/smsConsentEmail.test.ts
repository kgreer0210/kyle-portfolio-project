import { describe, expect, it } from "vitest";
import { buildSmsConsentEmail, type SmsConsentEmailData } from "@/lib/notifications";

const base: SmsConsentEmailData = {
  name: "Pat <Client>",
  recordId: "8f14e45f-ceea-467f-a8f5-1a2b3c4d5e6f",
};

describe("buildSmsConsentEmail", () => {
  it("is a notice: the name, the row id, and a pointer to Supabase", () => {
    const { subject, text, html } = buildSmsConsentEmail(base);
    expect(subject).toBe("SMS form: Pat <Client>");
    expect(text).toBe(
      [
        "New /sms form submission",
        "",
        "Name: Pat <Client>",
        "Record id: 8f14e45f-ceea-467f-a8f5-1a2b3c4d5e6f",
        "",
        "The full record is in Supabase: sms_consents, by this record id. No text message was sent.",
      ].join("\n"),
    );
    expect(html).toContain("Pat &lt;Client&gt;");
    expect(html).not.toContain("Pat <Client>");
  });

  it("carries no SMS opt-in data: no number, box state, status, version, or wording", () => {
    const { subject, text, html } = buildSmsConsentEmail(base);
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(/Mobile|Box|Checked|Text status|opted|Consent version|wording/i);
    }
  });
});
