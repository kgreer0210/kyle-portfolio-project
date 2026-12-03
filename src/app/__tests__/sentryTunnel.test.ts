import {
  createAttachmentEnvelopeItem,
  createEnvelope,
  createEventEnvelope,
  createSessionEnvelope,
  makeDsn,
  makeSession,
  serializeEnvelope,
} from "@sentry/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/monitoring/route";
import { SENTRY_DSN, SENTRY_INGEST_URL, prepareTunnelEnvelope } from "@/lib/sentryTunnel";

// Synthetic data only.
const PHONE = "+14785550123";
const IP = "203.0.113.9";
const SHARE_REF = "sharetoken123";

function envelope(header: Record<string, unknown>): string {
  return `${JSON.stringify(header)}\n{"type":"event"}\n{"message":"boom"}\n`;
}

function tunnelRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://www.kygrsolutions.com/monitoring", {
    method: "POST",
    body,
    headers: {
      "content-type": "text/plain;charset=UTF-8",
      "x-forwarded-for": IP,
      "x-vercel-forwarded-for": IP,
      "user-agent": "Mozilla/5.0 test",
      origin: "https://www.kygrsolutions.com",
      referer: `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
      cookie: "kygr_share_text=secret",
      ...headers,
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/monitoring (Sentry tunnel)", () => {
  it("forwards only the envelope, with no client IP or headers", async () => {
    const fetchMock = vi.fn(async () =>
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "x-sentry-rate-limits": "60::organization", "set-cookie": "a=b" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(
      tunnelRequest(
        envelope({
          dsn: SENTRY_DSN,
          trace: { trace_id: "abc", transaction: `GET /admin/tickets/new?share=${SHARE_REF}`, note: "x" },
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-sentry-rate-limits")).toBe("60::organization");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(SENTRY_INGEST_URL);
    expect(init.headers).toEqual({ "Content-Type": "application/x-sentry-envelope" });
    const sent = new TextDecoder().decode(init.body as Uint8Array);
    expect(sent).not.toContain(SHARE_REF);
    expect(sent).not.toContain(IP);
    expect(sent).not.toContain('"note"');
    expect(sent).toContain('"transaction":"GET /admin/tickets/new"');
    expect(sent).toContain('{"message":"boom"}');
  });

  it("rejects another DSN without forwarding", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(tunnelRequest(envelope({ dsn: "https://k@evil.example/1" })));
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed or oversized envelope", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect((await POST(tunnelRequest("not json\n{}"))).status).toBe(400);
    expect((await POST(tunnelRequest("null\n"))).status).toBe(400);
    const big = envelope({ dsn: SENTRY_DSN }) + "x".repeat(1024 * 1024);
    expect((await POST(tunnelRequest(big))).status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 502 when Sentry is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    expect((await POST(tunnelRequest(envelope({ dsn: SENTRY_DSN })))).status).toBe(502);
  });

  it("re-scrubs every item of an SDK-built envelope and drops unknown item types", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const dsn = makeDsn(SENTRY_DSN)!;
    const sdk = { sdk: { name: "sentry.javascript.nextjs", version: "11.21.0" } };
    // An error event as a browser that skipped our hooks would send it.
    const eventEnvelope = createEventEnvelope(
      {
        event_id: "0123456789abcdef0123456789abcdef",
        message: `failed for ${PHONE}`,
        request: {
          url: `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
          headers: { "User-Agent": "Mozilla/5.0 test", Referer: "https://www.kygrsolutions.com/sms" },
          cookies: { kygr_share_text: "secret" },
        },
        user: { ip_address: IP, id: "u1" },
        sdkProcessingMetadata: {
          dynamicSamplingContext: {
            trace_id: "abc",
            transaction: `GET /sms?phone=${PHONE}`,
            ...({ note: "x" } as object),
          },
        },
      },
      dsn,
      sdk,
      "/monitoring",
    );
    const [envelopeHeader, items] = eventEnvelope;
    const session = makeSession({ release: "r1", ipAddress: IP, userAgent: "Mozilla/5.0 test" });
    const sessionItem = createSessionEnvelope(session, dsn, sdk, "/monitoring")[1][0];
    const attachment = createAttachmentEnvelopeItem({ filename: "a.txt", data: `share=${SHARE_REF}` });
    const span = [
      { type: "span" },
      {
        items: [
          {
            name: `GET /admin/tickets/new?share=${SHARE_REF}`,
            attributes: { "client.address": { value: IP, type: "string" }, "network.local.address": { value: IP } },
          },
        ],
      },
    ];
    const body = serializeEnvelope(
      createEnvelope(envelopeHeader, [...items, sessionItem, attachment, span] as never),
    );

    const response = await POST(tunnelRequest(typeof body === "string" ? body : new TextDecoder().decode(body)));

    expect(response.status).toBe(200);
    const sent = new TextDecoder().decode((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as Uint8Array);
    for (const secret of [IP, PHONE, SHARE_REF, "Mozilla", "Referer", "kygr_share_text\":\"secret", "a.txt"]) {
      expect(sent).not.toContain(secret);
    }
    const lines = sent.trim().split("\n");
    const types = lines.slice(1).filter((_, index) => index % 2 === 0).map((line) => JSON.parse(line).type);
    expect(types).toEqual(["event", "session", "span"]);
    // Each item's length matches its re-serialized payload.
    for (let index = 1; index < lines.length; index += 2) {
      expect(JSON.parse(lines[index]).length).toBe(new TextEncoder().encode(lines[index + 1]).byteLength);
    }
  });

  it("rebuilds the envelope and item headers from known fields only", () => {
    const header = {
      dsn: SENTRY_DSN,
      event_id: "0123456789abcdef0123456789abcdef",
      sent_at: "2026-12-03T10:00:00.000Z",
      sdk: { name: "sentry.javascript.nextjs", version: "11.21.0", packages: [{ name: PHONE }] },
      trace: { trace_id: "abc", sample_rand: 0.4785550123, nested: { phone: PHONE } },
      forwarded_for: IP,
      user_agent: "Mozilla/5.0 test",
      referer: `https://www.kygrsolutions.com/admin?share=${SHARE_REF}`,
    };
    const itemHeader = {
      type: "span",
      length: 2,
      content_type: "application/vnd.sentry.items.span.v2+json",
      item_count: 1,
      filename: PHONE,
      origin: "https://www.kygrsolutions.com",
    };
    const raw = `${JSON.stringify(header)}\n${JSON.stringify({ ...itemHeader, length: undefined })}\n{"items":[]}\n`;
    const result = prepareTunnelEnvelope(new TextEncoder().encode(raw));
    if (!result.ok) throw new Error("expected ok");
    const [sentHeader, sentItemHeader] = new TextDecoder().decode(result.body).trim().split("\n").map((line) => JSON.parse(line));
    expect(sentHeader).toEqual({
      event_id: header.event_id,
      sent_at: header.sent_at,
      dsn: SENTRY_DSN,
      sdk: { name: "sentry.javascript.nextjs", version: "11.21.0" },
      trace: { trace_id: "abc", sample_rand: 0.4785550123 },
    });
    expect(sentItemHeader).toEqual({
      type: "span",
      length: new TextEncoder().encode('{"items":[]}').byteLength,
      content_type: itemHeader.content_type,
      item_count: 1,
    });
  });

  it("prepareTunnelEnvelope keeps a header-only envelope", () => {
    const result = prepareTunnelEnvelope(new TextEncoder().encode(JSON.stringify({ dsn: SENTRY_DSN })));
    expect(result.ok).toBe(true);
  });
});
