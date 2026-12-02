import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "@/data/smsConsent";

const db = vi.hoisted(() => ({
  inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
  fail: false,
}));
const sendSmsConsentEmail = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({
    from: (table: string) => ({
      insert: async (row: Record<string, unknown>) => {
        if (db.fail) return { error: { code: "08006" } };
        db.inserts.push({ table, row });
        return { error: null };
      },
    }),
  }),
}));
vi.mock("@/lib/notifications", () => ({ sendSmsConsentEmail }));

import { POST } from "@/app/api/sms-consent/route";

let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

function jsonRequest(body: Record<string, unknown>, ip = nextIp()) {
  return new NextRequest("https://www.kygrsolutions.com/api/sms-consent", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "TestBrowser/1.0",
      "x-real-ip": ip,
    },
    body: JSON.stringify(body),
  });
}

function formRequest(fields: Record<string, string>, ip = nextIp()) {
  return new NextRequest("https://www.kygrsolutions.com/api/sms-consent", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "NoScriptBrowser/1.0",
      referer: "https://www.kygrsolutions.com/sms",
      "x-real-ip": ip,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

afterEach(() => {
  db.inserts.length = 0;
  db.fail = false;
  sendSmsConsentEmail.mockClear();
  vi.restoreAllMocks();
});

describe("POST /api/sms-consent", () => {
  it("accepts an unchecked box and stores a full consent record with consent false", async () => {
    const response = await POST(
      jsonRequest(
        {
          name: "Pat Client",
          phone: "(478) 555-0123",
          pageUrl: "https://www.kygrsolutions.com/sms",
        },
        "198.51.100.7",
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      consent: false,
      message: "Thanks — we got your info. You have not opted in to text messages.",
    });
    expect(db.inserts).toHaveLength(1);
    const { table, row } = db.inserts[0];
    expect(table).toBe("sms_consents");
    expect(row).toMatchObject({
      method: "web_form",
      name: "Pat Client",
      phone_e164: "+14785550123",
      consent: false,
      consent_text: SMS_CONSENT_TEXT,
      consent_version: SMS_CONSENT_VERSION,
      ip_address: "198.51.100.7",
      user_agent: "TestBrowser/1.0",
      page_url: "https://www.kygrsolutions.com/sms",
    });
    expect(row.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(sendSmsConsentEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phoneE164: "+14785550123", consent: false }),
    );
  });

  it("stores consent true when the box is checked", async () => {
    const response = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123", consent: true }),
    );
    expect(await response.json()).toEqual({
      consent: true,
      message:
        "Thanks — you're set. Save (478) 777-5799 in your contacts as KYGR Solutions.",
    });
    expect(db.inserts[0].row.consent).toBe(true);
  });

  it("ignores any consent text the browser sends", async () => {
    await POST(
      jsonRequest({
        name: "Pat",
        phone: "4785550123",
        consent: true,
        consentText: "something else",
        consentVersion: "v0",
      }),
    );
    expect(db.inserts[0].row.consent_text).toBe(SMS_CONSENT_TEXT);
    expect(db.inserts[0].row.consent_version).toBe(SMS_CONSENT_VERSION);
  });

  it("rejects an invalid phone number and stores nothing", async () => {
    const response = await POST(jsonRequest({ name: "Pat", phone: "555-0123" }));
    expect(response.status).toBe(400);
    expect((await response.json()).errors.phone).toMatch(/valid US mobile/);
    expect(db.inserts).toEqual([]);
    expect(sendSmsConsentEmail).not.toHaveBeenCalled();
  });

  it("does not report success when the record cannot be stored", async () => {
    db.fail = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(jsonRequest({ name: "Pat", phone: "4785550123" }));
    expect(response.status).toBe(500);
    expect(sendSmsConsentEmail).not.toHaveBeenCalled();
  });

  it("drops honeypot submissions without storing them", async () => {
    const response = await POST(
      jsonRequest({ name: "Bot", phone: "4785550123", website: "spam" }),
    );
    expect(response.status).toBe(200);
    expect(db.inserts).toEqual([]);
  });

  it("rate limits repeated submissions from one IP", async () => {
    const ip = "192.0.2.50";
    for (let i = 0; i < 5; i += 1) {
      expect((await POST(jsonRequest({ name: "Pat", phone: "4785550123" }, ip))).status).toBe(200);
    }
    const limited = await POST(jsonRequest({ name: "Pat", phone: "4785550123" }, ip));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });

  it("handles a plain form post without JavaScript and redirects back to /sms", async () => {
    const unchecked = await POST(formRequest({ name: "Pat", phone: "478-555-0123" }));
    expect(unchecked.status).toBe(303);
    expect(unchecked.headers.get("location")).toBe(
      "https://www.kygrsolutions.com/sms?status=not-opted-in",
    );
    expect(db.inserts[0].row).toMatchObject({
      consent: false,
      page_url: "https://www.kygrsolutions.com/sms",
      user_agent: "NoScriptBrowser/1.0",
    });

    const checked = await POST(
      formRequest({ name: "Pat", phone: "478-555-0123", consent: "yes" }),
    );
    expect(checked.headers.get("location")).toBe(
      "https://www.kygrsolutions.com/sms?status=opted-in",
    );
    expect(db.inserts[1].row.consent).toBe(true);
  });
});
