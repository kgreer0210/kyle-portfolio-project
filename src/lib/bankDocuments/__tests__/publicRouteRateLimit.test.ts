import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface RpcCheck {
  key: string;
  limit: number;
  window_seconds: number;
}

const store = vi.hoisted(() => ({
  rows: new Map<string, number>(),
  failing: false,
}));

// Mirrors public.chat_rate_limit_hit (20261106120100_chat_rate_limits.sql):
// one counter per (bucket, window_start), with epoch-aligned fixed windows.
function chatRateLimitHit(name: string, { p_checks }: { p_checks: RpcCheck[] }) {
  if (name !== "chat_rate_limit_hit" || store.failing) {
    return { data: null, error: { code: "08006" } };
  }
  const now = Date.now() / 1000;
  const data = p_checks.map((check, index) => {
    const start = Math.floor(now / check.window_seconds) * check.window_seconds;
    const row = JSON.stringify([check.key, start]);
    const hits = (store.rows.get(row) ?? 0) + 1;
    store.rows.set(row, hits);
    return {
      ord: index + 1,
      allowed: hits <= check.limit,
      retry_after_seconds: Math.max(1, Math.ceil(start + check.window_seconds - now)),
    };
  });
  return { data, error: null };
}

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({ rpc: async (...args: Parameters<typeof chatRateLimitHit>) => chatRateLimitHit(...args) }),
}));

const HOUR_START = Date.parse("2027-01-04T15:00:00Z");

let limit: (request: NextRequest) => Promise<number | null>;

function hit(ip = "203.0.113.7") {
  return limit(
    new NextRequest("https://example.com/api/bank-upload/open", {
      method: "POST",
      headers: { "x-vercel-forwarded-for": ip },
    }),
  );
}

async function hitTimes(times: number) {
  const results: (number | null)[] = [];
  for (let i = 0; i < times; i++) results.push(await hit());
  return results;
}

function atMinute(minute: number) {
  vi.setSystemTime(HOUR_START + minute * 60_000);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  atMinute(0);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  store.rows.clear();
  store.failing = false;
  // A fresh module gives each test an empty in-memory limiter.
  vi.resetModules();
  ({ bankUploadRateLimit: limit } = await import("@/lib/bankDocuments/publicRoute"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  { name: "database limiter", secret: "test-secret", failing: false },
  { name: "in-memory limiter", secret: "", failing: false },
  { name: "in-memory fallback after a database error", secret: "test-secret", failing: true },
])("bankUploadRateLimit with the $name", ({ secret, failing }) => {
  beforeEach(() => {
    vi.stubEnv("RATE_LIMIT_SECRET", secret);
    store.failing = failing;
  });

  it.each([0, 10])("allows 20 requests in minute %i of the hour and refuses the 21st", async (minute) => {
    atMinute(minute);
    expect(await hitTimes(20)).toEqual(Array(20).fill(null));
    expect(await hit()).toBe(60);
    expect(store.rows.size > 0).toBe(secret !== "" && !failing);
  });

  it.each([0, 10])("allows 60 requests in an hour, starting at minute %i, then refuses until the next hour", async (minute) => {
    for (let i = 0; i < 3; i++) {
      atMinute(minute + i);
      expect(await hitTimes(20)).toEqual(Array(20).fill(null));
    }
    atMinute(minute + 3);
    expect(await hit()).toBe((60 - (minute + 3)) * 60);
    expect(await hit("203.0.113.8")).toBeNull();

    atMinute(60);
    expect(await hit()).toBeNull();
  });
});
