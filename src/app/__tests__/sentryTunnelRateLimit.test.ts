import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/monitoring/route";
import { SENTRY_DSN, SENTRY_INGEST_URL } from "@/lib/sentryTunnel";
import { SENTRY_TUNNEL_RATE_LIMIT } from "@/lib/sentryTunnelRateLimit";

const LIMIT = SENTRY_TUNNEL_RATE_LIMIT.limit;
const BODY = `${JSON.stringify({ dsn: SENTRY_DSN })}\n{"type":"event"}\n{"message":"boom"}\n`;

function post(ip: string, body = BODY): Promise<Response> {
  return POST(
    new Request("https://www.kygrsolutions.com/monitoring", {
      method: "POST",
      body,
      headers: { "x-vercel-forwarded-for": ip },
    }),
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
  // The database limiter is configured, so using it would show up here.
  vi.stubEnv("RATE_LIMIT_SECRET", "test-only-rate-limit-secret");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-only-key");
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("/monitoring rate limit", () => {
  it("answers 429 with Retry-After past the limit, per client, until the window ends", async () => {
    for (let i = 0; i < LIMIT; i += 1) expect((await post("198.51.100.1")).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(LIMIT);

    const limited = await post("198.51.100.1");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(fetchMock).toHaveBeenCalledTimes(LIMIT);

    // Checked before the body is read or parsed.
    expect((await post("198.51.100.1", "not json")).status).toBe(429);

    expect((await post("198.51.100.2")).status).toBe(200);

    vi.setSystemTime(new Date("2027-01-02T12:01:00Z"));
    expect((await post("198.51.100.1")).status).toBe(200);
  });

  it("counts invalid envelopes too and shares one bucket per IPv6 /64", async () => {
    for (let i = 0; i < LIMIT; i += 1) expect((await post("2001:db8:1:2::1", "x")).status).toBe(400);
    expect((await post("2001:db8:1:2::ffff")).status).toBe(429);
  });

  it("never calls the database", async () => {
    expect((await post("198.51.100.3")).status).toBe(200);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([SENTRY_INGEST_URL]);
  });
});
