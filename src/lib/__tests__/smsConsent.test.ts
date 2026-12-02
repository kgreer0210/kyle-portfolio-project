import { describe, expect, it } from "vitest";
import {
  buildSmsConsentRecord,
  smsPageUrlFor,
  normalizeUsMobileNumber,
  parseSmsConsentInput,
} from "../smsConsent";
import {
  resolveSmsConsentText,
  SMS_CONSENT_TEXT,
  SMS_CONSENT_VERSION,
} from "@/data/smsConsent";

describe("normalizeUsMobileNumber", () => {
  it.each([
    ["(478) 555-0123", "+14785550123"],
    ["478.555.0123", "+14785550123"],
    ["4785550123", "+14785550123"],
    ["1 478 555 0123", "+14785550123"],
    ["+1 (478) 555-0123", "+14785550123"],
  ])("reads %s as %s", (input, expected) => {
    expect(normalizeUsMobileNumber(input)).toBe(expected);
  });

  it.each([
    "",
    "555-0123",
    "(078) 555-0123",
    "(478) 155-0123",
    "(911) 555-0123",
    "+44 20 7946 0958",
    "478-555-0123 ext 4",
    "47855501234",
  ])("rejects %j", (input) => {
    expect(normalizeUsMobileNumber(input)).toBeNull();
  });
});

describe("parseSmsConsentInput", () => {
  it("accepts a submission with the box unchecked", () => {
    expect(parseSmsConsentInput({ name: " Pat ", phone: "478-555-0123" })).toEqual({
      ok: true,
      value: { name: "Pat", phoneE164: "+14785550123", consent: false },
    });
  });

  it.each([true, "yes", "on", "true"])("reads consent %j as checked", (consent) => {
    const result = parseSmsConsentInput({ name: "Pat", phone: "4785550123", consent });
    expect(result.ok && result.value.consent).toBe(true);
  });

  it.each([false, "", "no", undefined, 1])("reads consent %j as unchecked", (consent) => {
    const result = parseSmsConsentInput({ name: "Pat", phone: "4785550123", consent });
    expect(result.ok && result.value.consent).toBe(false);
  });

  it("requires a name and a valid US mobile number", () => {
    expect(parseSmsConsentInput({})).toEqual({
      ok: false,
      errors: { name: "Name is required", phone: "Mobile number is required" },
    });
    const bad = parseSmsConsentInput({ name: "x".repeat(101), phone: "123" });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.errors.name).toMatch(/100 characters/);
    expect(!bad.ok && bad.errors.phone).toMatch(/valid US mobile/);
  });
});

describe("smsPageUrlFor", () => {
  it("uses the production /sms page on the production hosts", () => {
    expect(smsPageUrlFor("https://www.kygrsolutions.com/api/sms-consent")).toBe(
      "https://www.kygrsolutions.com/sms",
    );
    expect(smsPageUrlFor("https://kygrsolutions.com/api/sms-consent?x=1")).toBe(
      "https://www.kygrsolutions.com/sms",
    );
  });

  it("uses a preview's own origin, without credentials, query, or fragment", () => {
    expect(
      smsPageUrlFor("https://user:secret@kygr-git-x.vercel.app:8443/api/sms-consent?token=a#frag"),
    ).toBe("https://kygr-git-x.vercel.app:8443/sms");
  });

  it("falls back to the production page for anything unparseable", () => {
    expect(smsPageUrlFor("not a url")).toBe("https://www.kygrsolutions.com/sms");
    expect(smsPageUrlFor("ftp://example.com/x")).toBe("https://www.kygrsolutions.com/sms");
  });
});

describe("buildSmsConsentRecord", () => {
  it("records the server's consent text and version with the submission metadata", () => {
    const record = buildSmsConsentRecord({
      submission: { name: "Pat", phoneE164: "+14785550123", consent: true },
      consentVersion: SMS_CONSENT_VERSION,
      consentText: SMS_CONSENT_TEXT,
      ipAddress: "203.0.113.9",
      userAgent: "  Mozilla/5.0  ",
      pageUrl: "https://www.kygrsolutions.com/sms",
      now: new Date("2026-12-02T15:04:05.000Z"),
    });
    expect(record).toEqual({
      method: "web_form",
      name: "Pat",
      phone_e164: "+14785550123",
      consent: true,
      consent_text: SMS_CONSENT_TEXT,
      consent_version: SMS_CONSENT_VERSION,
      occurred_at: "2026-12-02T15:04:05.000Z",
      ip_address: "203.0.113.9",
      user_agent: "Mozilla/5.0",
      page_url: "https://www.kygrsolutions.com/sms",
    });
  });

  it("stores the checkbox label verbatim", () => {
    expect(SMS_CONSENT_TEXT).toBe(
      "I agree to receive customer care text messages from Kyle at KYGR Solutions LLC at the mobile number provided, about my support requests and project updates. Message frequency varies. Message & data rates may apply. Reply HELP for help, STOP to opt out. Consent is not a condition of purchase. Terms · Privacy Policy",
    );
    expect(SMS_CONSENT_VERSION).toBe("sms-consent-v2-2026-12-02");
  });
});

describe("resolveSmsConsentText", () => {
  it("returns the server's text for the current version only", () => {
    expect(resolveSmsConsentText(SMS_CONSENT_VERSION)).toBe(SMS_CONSENT_TEXT);
    expect(resolveSmsConsentText("sms-consent-v0")).toBeNull();
    expect(resolveSmsConsentText("toString")).toBeNull();
    expect(resolveSmsConsentText(undefined)).toBeNull();
  });
});
