import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  sendChatDigestEmail,
  sendContactLeadDiscord,
  sendContactLeadEmail,
  sendContactLeadNotifications,
  type ChatDigestEmailData,
  type ContactLeadNotificationData,
} from "@/lib/notifications";

// The real Resend SDK runs here; only fetch is stubbed, with the response
// bodies Resend and Discord document.

const lead: ContactLeadNotificationData = {
  name: "Jane Visitor",
  email: "jane@example.com",
  subject: "Web app",
  message: "I need a booking site.",
  qualification: null,
};

const digest: ChatDigestEmailData = {
  conversationId: "3f2b8c1e-9d4a-4c7b-8e21-5a6f7b8c9d0e",
  visitorName: "Jane Visitor",
  visitorEmail: "jane@example.com",
  startedAt: "2026-11-06T12:00:00.000Z",
  endedAt: "2026-11-06T12:10:00.000Z",
  transcript: [{ role: "user", content: "I need a booking site." }],
  scoring: null,
};

const DISCORD_URL = "https://discord.test/api/webhooks/1/secret-token";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const resendOk = () => json(200, { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
const resendRejected = () =>
  json(422, {
    statusCode: 422,
    name: "validation_error",
    message: "Invalid `reply_to` field: jane@example.com",
  });
const discordOk = () => new Response(null, { status: 204 });
const discordLimited = () =>
  json(429, { message: "You are being rate limited.", retry_after: 1.2, global: false });

let resendReply: () => Promise<Response> | Response;
let discordReply: () => Promise<Response> | Response;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) =>
  String(url).startsWith(DISCORD_URL) ? discordReply() : resendReply(),
);
let errorLog: ReturnType<typeof vi.spyOn>;

function logged() {
  return JSON.stringify(errorLog.mock.calls);
}

beforeEach(() => {
  resendReply = resendOk;
  discordReply = discordOk;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("DISCORD_WEBHOOK_URL", DISCORD_URL);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  ["contact lead email", (o?: { idempotencyKey?: string; timeoutMs?: number }) => sendContactLeadEmail(lead, o)],
  ["chat digest email", (o?: { idempotencyKey?: string; timeoutMs?: number }) => sendChatDigestEmail(digest, o)],
])("%s", (_name, send) => {
  it("reports a sent email", async () => {
    expect(await send()).toEqual({ status: "sent" });
  });

  it("reports and logs an error Resend returns, without content", async () => {
    resendReply = resendRejected;
    expect(await send()).toEqual({ status: "failed", error: "validation_error:422" });
    expect(logged()).toContain("validation_error");
    expect(logged()).not.toContain("jane@example.com");
  });

  it("reports a network failure", async () => {
    resendReply = () => Promise.reject(new TypeError("fetch failed"));
    expect(await send()).toEqual({ status: "failed", error: "application_error" });
  });

  it("reports missing configuration apart from failure", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    expect(await send()).toEqual({ status: "not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the idempotency key", async () => {
    await send({ idempotencyKey: "lead/1" });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("idempotency-key")).toBe("lead/1");
  });

  it("gives up on a request that hangs", async () => {
    vi.useFakeTimers();
    resendReply = () => new Promise(() => {});
    const result = send({ timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({ status: "failed", error: "timeout" });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});

describe("contact lead Discord", () => {
  it("reports a sent message", async () => {
    expect(await sendContactLeadDiscord(lead)).toEqual({ status: "sent" });
  });

  it("reports and logs an error status", async () => {
    discordReply = discordLimited;
    expect(await sendContactLeadDiscord(lead)).toEqual({ status: "failed", error: "http_429" });
    expect(logged()).toContain("http_429");
  });

  it("never logs the webhook URL from a thrown error", async () => {
    discordReply = () => Promise.reject(new TypeError(`Failed to parse URL from ${DISCORD_URL}`));
    expect(await sendContactLeadDiscord(lead)).toEqual({ status: "failed", error: "network_error" });
    expect(errorLog).toHaveBeenCalled();
    expect(logged()).not.toContain("secret-token");
  });

  it("reports missing configuration", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "");
    expect(await sendContactLeadDiscord(lead)).toEqual({ status: "not_configured" });
  });

  it("gives up on a request that hangs", async () => {
    vi.useFakeTimers();
    discordReply = () => new Promise(() => {});
    const result = sendContactLeadDiscord(lead, { timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({ status: "failed", error: "timeout" });
  });
});

it("returns each channel's result from the fan-out", async () => {
  resendReply = resendRejected;
  expect(await sendContactLeadNotifications(lead)).toEqual({
    email: { status: "failed", error: "validation_error:422" },
    discord: { status: "sent" },
  });
});
