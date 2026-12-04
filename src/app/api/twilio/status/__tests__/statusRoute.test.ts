import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desk = vi.hoisted(() => ({
  calls: [] as unknown[],
  result: { status: "applied" } as unknown,
  throws: false,
}));

vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    recordTextDelivery: async (input: unknown) => {
      desk.calls.push(input);
      if (desk.throws) throw new Error("database down +14785550101");
      return desk.result;
    },
  }),
}));

import { POST } from "@/app/api/twilio/status/route";

const siteUrl = "https://kygrsolutions.test";
const callbackUrl = `${siteUrl}/api/twilio/status`;
const authToken = "status-token";

function form(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    MessageSid: "SMout1",
    MessageStatus: "undelivered",
    ErrorCode: "30003",
    To: "+14785550101",
    From: "+14787775799",
    AccountSid: "AC123",
    ...overrides,
  }).toString();
}

function sign(rawBody: string, url = callbackUrl, token = authToken) {
  const params = new URLSearchParams(rawBody);
  const data = [...params.keys()].sort().reduce((acc, key) => acc + key + params.get(key), url);
  return createHmac("sha1", token).update(data).digest("base64");
}

function post(rawBody: string, signature: string | null) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (signature) headers["x-twilio-signature"] = signature;
  // The URL Twilio reached may differ behind a proxy: the signature is
  // checked against the configured site URL, never the request's.
  return POST(new NextRequest("http://internal-host:3000/api/twilio/status", { method: "POST", headers, body: rawBody }));
}

beforeEach(() => {
  vi.stubEnv("TWILIO_AUTH_TOKEN", authToken);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", `${siteUrl}/`);
  desk.calls.length = 0;
  desk.result = { status: "applied" };
  desk.throws = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Twilio status callback route", () => {
  it("rejects a bad, missing or wrong-URL signature before the desk sees anything", async () => {
    const rawBody = form();
    for (const signature of [
      sign(rawBody, callbackUrl, "wrong-token"),
      null,
      sign(rawBody, `${siteUrl}/api/twilio/sms`),
      sign(form({ MessageStatus: "delivered" })),
    ]) {
      const response = await post(rawBody, signature);
      expect(response.status).toBe(403);
    }
    expect(desk.calls).toEqual([]);
  });

  it("is unavailable without Twilio's auth token", async () => {
    vi.stubEnv("TWILIO_AUTH_TOKEN", "");
    const rawBody = form();

    expect((await post(rawBody, sign(rawBody))).status).toBe(503);
    expect(desk.calls).toEqual([]);
  });

  it("hands the desk only the MessageSid, status and error code", async () => {
    const rawBody = form();

    const response = await post(rawBody, sign(rawBody));

    expect(response.status).toBe(204);
    expect(desk.calls).toEqual([{ providerMessageId: "SMout1", status: "undelivered", errorCode: "30003" }]);
  });

  it("answers 2xx for a callback the desk staged or ignored, so Twilio doesn't retry it", async () => {
    for (const status of ["staged", "ignored", "stale"]) {
      desk.calls.length = 0;
      desk.result = { status };
      const rawBody = form({ MessageSid: "SMnobody", ErrorCode: "" });

      expect((await post(rawBody, sign(rawBody))).status).toBe(204);
      expect(desk.calls).toEqual([{ providerMessageId: "SMnobody", status: "undelivered", errorCode: null }]);
    }

    const noSid = form({ MessageSid: "" });
    expect((await post(noSid, sign(noSid))).status).toBe(204);
    expect(desk.calls).toHaveLength(1);
  });

  it("answers 500 when the desk fails, logging no number, so Twilio retries", async () => {
    desk.throws = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const rawBody = form();

    const response = await post(rawBody, sign(rawBody));

    expect(response.status).toBe(500);
    expect(error.mock.calls.flat().map(String).join(" ")).not.toMatch(/4785/);
    error.mockRestore();
  });
});
