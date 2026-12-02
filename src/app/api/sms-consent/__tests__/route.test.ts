import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "@/data/smsConsent";

const db = vi.hoisted(() => ({
  inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  fail: false,
  optedOut: false,
  rpcFail: false,
}));
const sendSmsConsentEmail = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => ({
        select: (columns: string) => ({
          single: async () => {
            if (db.fail) return { data: null, error: { code: "08006" } };
            expect(columns).toBe("id");
            db.inserts.push({ table, row });
            return { data: { id: `row-${db.inserts.length}` }, error: null };
          },
        }),
      }),
    }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      db.rpcCalls.push({ fn, args });
      if (db.rpcFail) return { data: null, error: { code: "42883" } };
      return { data: db.optedOut, error: null };
    },
  }),
}));
vi.mock("@/lib/notifications", () => ({ sendSmsConsentEmail }));

import { POST } from "@/app/api/sms-consent/route";

const ENDPOINT = "https://www.kygrsolutions.com/api/sms-consent";
const SITE = "https://www.kygrsolutions.com";

let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

function jsonRequest(
  body: Record<string, unknown>,
  { ip = nextIp(), headers = {} }: { ip?: string; headers?: Record<string, string> } = {},
) {
  return new NextRequest(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "TestBrowser/1.0",
      origin: SITE,
      "x-real-ip": ip,
      ...headers,
    },
    body: JSON.stringify({ consentVersion: SMS_CONSENT_VERSION, ...body }),
  });
}

function formRequest(
  fields: Record<string, string>,
  { ip = nextIp(), headers = {} }: { ip?: string; headers?: Record<string, string> } = {},
) {
  return new NextRequest(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "NoScriptBrowser/1.0",
      origin: SITE,
      "x-real-ip": ip,
      ...headers,
    },
    body: new URLSearchParams({
      consentVersion: SMS_CONSENT_VERSION,
      ...fields,
    }).toString(),
  });
}

beforeEach(() => {
  vi.stubEnv("RATE_LIMIT_SECRET", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  db.inserts.length = 0;
  db.rpcCalls.length = 0;
  db.fail = false;
  db.optedOut = false;
  db.rpcFail = false;
  sendSmsConsentEmail.mockClear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/sms-consent", () => {
  it("accepts an unchecked box and stores a full consent record with consent false", async () => {
    const response = await POST(
      jsonRequest(
        {
          name: "Pat Client",
          phone: "(478) 555-0123",
        },
        { ip: "198.51.100.7" },
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "unchecked",
      consent: false,
      message: "Thanks, I got your info. You haven't opted in to text messages.",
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
      page_url: `${SITE}/sms`,
    });
    expect(row.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // An unchecked form never changes opt-out status, so there's nothing to check.
    expect(db.rpcCalls).toEqual([]);
    // A notice only: no mobile number or consent wording goes to the email
    // provider. The row id points Kyle at the full record in Supabase.
    expect(sendSmsConsentEmail).toHaveBeenCalledTimes(1);
    expect(sendSmsConsentEmail).toHaveBeenCalledWith({
      name: "Pat Client",
      consent: false,
      effectiveStatus: "not-checked",
      consentVersion: SMS_CONSENT_VERSION,
      recordId: "row-1",
    });
    const emailed = JSON.stringify(sendSmsConsentEmail.mock.calls[0]);
    expect(emailed).not.toContain("4785550123");
    expect(emailed).not.toContain("555-0123");
    expect(emailed).not.toContain(SMS_CONSENT_TEXT);
  });

  it("never puts the mobile number or consent wording in Kyle's email for a checked box", async () => {
    await POST(jsonRequest({ name: "Pat", phone: "(478) 555-0199", consent: true }));
    expect(sendSmsConsentEmail).toHaveBeenCalledWith({
      name: "Pat",
      consent: true,
      effectiveStatus: "opted-in",
      consentVersion: SMS_CONSENT_VERSION,
      recordId: "row-1",
    });
    const emailed = JSON.stringify(sendSmsConsentEmail.mock.calls[0]);
    expect(emailed).not.toContain("4785550199");
    expect(emailed).not.toContain("555-0199");
    expect(emailed).not.toContain("Message & data rates");
  });

  const CHECKED_MESSAGE =
    "Thanks, I got your info. If you ever texted STOP to (478) 777-5799, text START to that number to turn texts back on.";

  it("stores consent true when the box is checked and the number has no STOP", async () => {
    const response = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123", consent: true }),
    );
    expect(await response.json()).toEqual({
      status: "checked",
      consent: true,
      message: CHECKED_MESSAGE,
    });
    expect(db.inserts[0].row.consent).toBe(true);
    expect(db.rpcCalls).toEqual([
      { fn: "sms_is_opted_out", args: { p_phone_e164: "+14785550123" } },
    ]);
    expect(sendSmsConsentEmail).toHaveBeenCalledWith(
      expect.objectContaining({ consent: true, effectiveStatus: "opted-in" }),
    );
  });

  it("gives a STOPped number the same response; only Kyle's email says it's still opted out", async () => {
    const clear = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123", consent: true }),
    );
    db.optedOut = true;
    const stopped = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123", consent: true }),
    );
    expect(stopped.status).toBe(clear.status);
    expect(await stopped.json()).toEqual(await clear.json());
    // The checked row is still stored as proof; it just doesn't clear the STOP.
    expect(db.inserts[1].row.consent).toBe(true);
    expect(sendSmsConsentEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({ consent: true, effectiveStatus: "stopped" }),
    );
  });

  it("gives the same response and tells Kyle the status is unknown when the STOP lookup fails", async () => {
    db.rpcFail = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123", consent: true }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "checked",
      consent: true,
      message: CHECKED_MESSAGE,
    });
    expect(db.inserts).toHaveLength(1);
    expect(error).toHaveBeenCalledWith("[sms-consent] Opt-out check failed:", "42883");
    expect(sendSmsConsentEmail).toHaveBeenCalledWith(
      expect.objectContaining({ consent: true, effectiveStatus: "unknown" }),
    );
  });

  it("stores the server-owned page URL, never the submitted one or the Referer", async () => {
    await POST(
      jsonRequest(
        {
          name: "Pat",
          phone: "4785550123",
          pageUrl: "https://user:pw@evil.example/sms?token=x#y",
        },
        { headers: { referer: `${SITE}/sms?utm_source=x#frag` } },
      ),
    );
    expect(db.inserts[0].row.page_url).toBe(`${SITE}/sms`);
  });

  it("stores the server's text for the submitted version, not text the browser sends", async () => {
    await POST(
      jsonRequest({
        name: "Pat",
        phone: "4785550123",
        consent: true,
        consentText: "something else",
      }),
    );
    expect(db.inserts[0].row.consent_text).toBe(SMS_CONSENT_TEXT);
    expect(db.inserts[0].row.consent_version).toBe(SMS_CONSENT_VERSION);
  });

  it.each([["sms-consent-v0"], [""], [undefined]])(
    "asks for a reload and stores nothing when the consent version is %j",
    async (consentVersion) => {
      const response = await POST(
        jsonRequest({ name: "Pat", phone: "4785550123", consent: true, consentVersion }),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "This page has changed since you opened it. Please reload it and submit again.",
        code: "stale",
      });
      expect(db.inserts).toEqual([]);
      expect(sendSmsConsentEmail).not.toHaveBeenCalled();
    },
  );

  it("rejects an invalid phone number and stores nothing", async () => {
    const response = await POST(jsonRequest({ name: "Pat", phone: "555-0123" }));
    expect(response.status).toBe(400);
    expect((await response.json()).errors.phone).toMatch(/valid US mobile/);
    expect(db.inserts).toEqual([]);
    expect(sendSmsConsentEmail).not.toHaveBeenCalled();
  });

  it("does not report success when the record cannot be stored, and logs no personal data", async () => {
    db.fail = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(jsonRequest({ name: "Pat Client", phone: "4785550123" }));
    expect(response.status).toBe(500);
    expect(sendSmsConsentEmail).not.toHaveBeenCalled();
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain("Pat Client");
    expect(logged).not.toContain("4785550123");
  });

  it("drops honeypot submissions without storing them", async () => {
    const response = await POST(
      jsonRequest({ name: "Bot", phone: "4785550123", website: "spam" }),
    );
    expect(response.status).toBe(200);
    expect(db.inserts).toEqual([]);
  });

  it("rate limits repeated submissions from one IP, before parsing the body", async () => {
    const ip = "192.0.2.50";
    for (let i = 0; i < 5; i += 1) {
      expect(
        (await POST(jsonRequest({ name: "Pat", phone: "4785550123" }, { ip }))).status,
      ).toBe(200);
    }
    const malformed = new NextRequest(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE, "x-real-ip": ip },
      body: "{not json",
    });
    const limited = await POST(malformed);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });

  it("buckets IPv6 clients by /64", async () => {
    for (let i = 1; i <= 5; i += 1) {
      const ip = `2001:db8:aa:bb::${i}`;
      expect(
        (await POST(jsonRequest({ name: "Pat", phone: "4785550123" }, { ip }))).status,
      ).toBe(200);
    }
    const limited = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123" }, { ip: "2001:db8:aa:bb:ffff::9" }),
    );
    expect(limited.status).toBe(429);
  });

  it("rejects an oversized body without storing it", async () => {
    const response = await POST(
      jsonRequest({ name: "Pat", phone: "4785550123", padding: "x".repeat(9000) }),
    );
    expect(response.status).toBe(413);
    expect(db.inserts).toEqual([]);
  });

  it("accepts only JSON and urlencoded bodies", async () => {
    const form = new FormData();
    form.set("name", "Pat");
    form.set("phone", "4785550123");
    const response = await POST(
      new NextRequest(ENDPOINT, {
        method: "POST",
        headers: { origin: SITE, "x-real-ip": nextIp() },
        body: form,
      }),
    );
    expect(response.status).toBe(415);
    expect(db.inserts).toEqual([]);
  });

  it.each([
    ["a cross-site Origin", { origin: "https://evil.example" }],
    ["a null Origin", { origin: "null" }],
    ["a cross-site Sec-Fetch-Site with no Origin", { origin: "", "sec-fetch-site": "cross-site" }],
    ["a cross-site Referer with no Origin", { origin: "", referer: "https://evil.example/x" }],
  ])("rejects %s", async (_label, headers) => {
    const cleaned = Object.fromEntries(
      Object.entries(headers as Record<string, string>).filter(([, v]) => v !== ""),
    );
    const request = new NextRequest(ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-real-ip": nextIp(),
        ...cleaned,
      },
      body: new URLSearchParams({
        name: "Pat",
        phone: "4785550123",
        consent: "yes",
        consentVersion: SMS_CONSENT_VERSION,
      }).toString(),
    });
    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(db.inserts).toEqual([]);
  });

  it("accepts a same-origin Referer or Sec-Fetch-Site when Origin is absent", async () => {
    const variants: Array<Record<string, string>> = [
      { referer: `${SITE}/sms` },
      { "sec-fetch-site": "same-origin" },
    ];
    for (const headers of variants) {
      const request = new NextRequest(ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": nextIp(),
          ...headers,
        },
        body: JSON.stringify({
          name: "Pat",
          phone: "4785550123",
          consentVersion: SMS_CONSENT_VERSION,
        }),
      });
      expect((await POST(request)).status).toBe(200);
    }
  });

  it("handles a plain form post without JavaScript and redirects back to /sms", async () => {
    const unchecked = await POST(formRequest({ name: "Pat", phone: "478-555-0123" }));
    expect(unchecked.status).toBe(303);
    expect(unchecked.headers.get("location")).toBe(`${SITE}/sms?status=unchecked`);
    expect(db.inserts[0].row).toMatchObject({
      consent: false,
      consent_version: SMS_CONSENT_VERSION,
      page_url: `${SITE}/sms`,
      user_agent: "NoScriptBrowser/1.0",
    });

    const checked = await POST(
      formRequest({ name: "Pat", phone: "478-555-0123", consent: "yes" }),
    );
    expect(checked.headers.get("location")).toBe(`${SITE}/sms?status=checked`);
    expect(db.inserts[1].row.consent).toBe(true);

    // A STOPped number gets the very same redirect.
    db.optedOut = true;
    const stopped = await POST(
      formRequest({ name: "Pat", phone: "478-555-0123", consent: "yes" }),
    );
    expect(stopped.headers.get("location")).toBe(`${SITE}/sms?status=checked`);

    const stale = await POST(
      formRequest({ name: "Pat", phone: "478-555-0123", consentVersion: "old" }),
    );
    expect(stale.headers.get("location")).toBe(`${SITE}/sms?status=stale`);
  });

  it("stores a preview deployment's own /sms URL", async () => {
    const request = new NextRequest(
      "https://preview.example.vercel.app/api/sms-consent",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://preview.example.vercel.app",
          "x-real-ip": nextIp(),
        },
        body: new URLSearchParams({
          name: "Pat",
          phone: "4785550123",
          consentVersion: SMS_CONSENT_VERSION,
        }).toString(),
      },
    );
    expect((await POST(request)).status).toBe(303);
    expect(db.inserts[0].row.page_url).toBe("https://preview.example.vercel.app/sms");
  });
});
