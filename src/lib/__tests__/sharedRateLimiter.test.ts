import { afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  rpc: vi.fn(),
  throwOnCreate: null as Error | null,
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => {
    if (store.throwOnCreate) throw store.throwOnCreate;
    return { rpc: store.rpc };
  },
}));

import { createMemoryRateLimiter } from "@/lib/rateLimit";
import { getSharedRateLimiter } from "@/lib/sharedRateLimiter";

const SENSITIVE = "password=hunter2 host=db.internal key=sms-ip:abc123";
const checks = [{ key: "sms-ip:abc123", limit: 5, windowSeconds: 60 }];

function loggedText(spy: ReturnType<typeof vi.spyOn>): string {
  return JSON.stringify(spy.mock.calls);
}

afterEach(() => {
  store.rpc.mockReset();
  store.throwOnCreate = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getSharedRateLimiter fallback logging", () => {
  it("logs only a safe code when the provider returns an error with sensitive text", async () => {
    vi.stubEnv("RATE_LIMIT_SECRET", "test-secret");
    store.rpc.mockResolvedValue({
      data: null,
      error: { message: `connection failed: ${SENSITIVE}`, code: "08006", details: SENSITIVE },
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const { limiter } = getSharedRateLimiter(createMemoryRateLimiter(), "sms-consent");
    const results = await limiter.hit(checks);

    expect(results[0].allowed).toBe(true); // fell back to memory
    expect(error).toHaveBeenCalledWith(
      "[sms-consent] Rate limit store failed; using per-instance limits:",
      "RateLimitStoreError 08006",
    );
    expect(loggedText(error)).not.toMatch(/hunter2|db\.internal|sms-ip|connection failed/);
  });

  it("logs only the error name when building the client throws with sensitive text", async () => {
    vi.stubEnv("RATE_LIMIT_SECRET", "test-secret");
    store.throwOnCreate = new Error(`missing env: ${SENSITIVE}`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const { limiter } = getSharedRateLimiter(createMemoryRateLimiter(), "chat-abuse");
    await limiter.hit(checks);

    expect(error).toHaveBeenCalledWith(
      "[chat-abuse] Rate limit store failed; using per-instance limits:",
      "Error",
    );
    expect(loggedText(error)).not.toMatch(/hunter2|db\.internal|sms-ip|missing env/);
  });
});
