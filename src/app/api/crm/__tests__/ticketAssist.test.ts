import { readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../../../../../next.config";

const streamText = vi.hoisted(() =>
  vi.fn<
    (options: {
      system: string;
      messages: Array<{ role: string; content: string }>;
    }) => { toTextStreamResponse: () => Response }
  >(() => ({
    toTextStreamResponse: () => new Response("Which page is this on?"),
  })),
);
const world = vi.hoisted(() => ({ userId: "user-0", userCount: 0, authError: "" }));

interface RpcCheck {
  key: string;
  limit: number;
  window_seconds: number;
}
const rpc = vi.hoisted(() =>
  vi.fn<(name: string, args: { p_checks: RpcCheck[] }) => Promise<{ data: unknown; error: unknown }>>(),
);

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText,
}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => "mock-model" }),
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiClientUser: async () => {
    if (world.authError) throw new Error(world.authError);
    return {
      user: { id: world.userId },
      profile: { id: world.userId, email: "jane@acme.com", role: "client" },
      membership: { organization_id: "org-1", organizations: { name: "Acme" } },
    };
  },
}));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => ({ rpc }) }));

import { POST } from "@/app/api/crm/tickets/assist/route";
import { buildSystemPrompt } from "@/lib/chatKnowledge";

function knowledge(filename: string) {
  return readFileSync(path.join(process.cwd(), "src", "data", "knowledge", filename), "utf8");
}

function heading(filename: string) {
  return knowledge(filename).split("\n")[0];
}

function nextUser() {
  world.userCount += 1;
  world.userId = `3f2b8c1e-9d4a-4c7b-8e21-${String(world.userCount).padStart(12, "0")}`;
}

function assist(body: unknown = { messages: [{ role: "user", content: "My contact form is broken" }] }) {
  return POST(
    new NextRequest("https://example.test/api/crm/tickets/assist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function assistPrompt() {
  const response = await assist();
  expect(response.status).toBe(200);
  return streamText.mock.calls[0][0].system;
}

beforeEach(() => {
  nextUser();
  world.authError = "";
  rpc.mockReset();
  // Ten seconds into an hour, so no fixed window rolls over mid-test.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T15:00:10Z") });
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("RATE_LIMIT_SECRET", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("POST /api/crm/tickets/assist prompt", () => {
  it("never gives the client-facing model the internal triage rubric", async () => {
    const prompt = await assistPrompt();
    expect(prompt).not.toContain(heading("ticket-triage.md"));
    for (const internal of [
      "never shown to clients",
      "Priority rubric",
      "Billing context",
      "trade-agreement",
      "likely_out_of_scope",
    ]) {
      expect(knowledge("ticket-triage.md")).toContain(internal);
      expect(prompt).not.toContain(internal);
    }
  });

  it("uses the separate client-safe checklist", async () => {
    const prompt = await assistPrompt();
    expect(prompt).toContain(knowledge("ticket-assist.md"));
  });

  it("keeps internal triage and pricing language out of the checklist", () => {
    expect(knowledge("ticket-assist.md")).not.toMatch(
      /triage|internal|rubric|priority|out.of.scope|trade.agreement|monthly.plan|pricing|billed/i,
    );
  });

  it("bundles the checklist into the production function", () => {
    const includes = (nextConfig as { outputFileTracingIncludes?: Record<string, string[]> })
      .outputFileTracingIncludes;
    expect(includes?.["/api/crm/tickets/assist"]).toContain("./src/data/knowledge/**/*.md");
  });

  it("keeps both Ticket files out of the public visitor assistant", () => {
    const prompt = buildSystemPrompt({ messageCount: 1 });
    expect(prompt).toContain(heading("bio.md"));
    expect(prompt).not.toContain(heading("ticket-triage.md"));
    expect(prompt).not.toContain(heading("ticket-assist.md"));
  });
});

const PER_MINUTE = 10;
const PER_HOUR = 60;

async function assistTimes(count: number) {
  for (let i = 0; i < count; i += 1) {
    expect((await assist()).status).toBe(200);
  }
}

describe("POST /api/crm/tickets/assist rate limit", () => {
  it("answers 429 in the route's error shape without calling the model", async () => {
    await assistTimes(PER_MINUTE);
    const response = await assist();

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("50");
    expect(await response.json()).toEqual({
      error: "You've sent a lot of messages to the ticket assistant. Please try again in about a minute, or use the form to submit your ticket now.",
    });
    expect(streamText).toHaveBeenCalledTimes(PER_MINUTE);

    vi.setSystemTime(new Date("2027-01-02T15:01:00Z"));
    expect((await assist()).status).toBe(200);
  });

  it("limits each user separately, even within one organization", async () => {
    await assistTimes(PER_MINUTE);
    expect((await assist()).status).toBe(429);

    nextUser();
    expect((await assist()).status).toBe(200);
  });

  it("caps messages per hour across minutes", async () => {
    for (let minute = 0; minute < PER_HOUR / PER_MINUTE; minute += 1) {
      vi.setSystemTime(new Date(`2027-01-02T15:0${minute}:00Z`));
      await assistTimes(PER_MINUTE);
    }
    vi.setSystemTime(new Date("2027-01-02T15:20:00Z"));
    const response = await assist();

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("2400");
    expect((await response.json()).error).toContain("in about 40 minutes");
    expect(streamText).toHaveBeenCalledTimes(PER_HOUR);
  });

  it("counts only valid messages that would reach the model", async () => {
    for (let i = 0; i < PER_MINUTE; i += 1) {
      expect((await assist({ messages: [] })).status).toBe(400);
      expect((await assist({ messages: [{ role: "user", content: " " }] })).status).toBe(400);
    }
    vi.stubEnv("OPENROUTER_API_KEY", "");
    for (let i = 0; i < PER_MINUTE; i += 1) expect((await assist()).status).toBe(503);
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");

    await assistTimes(PER_MINUTE);
    expect((await assist()).status).toBe(429);
  });

  it("uses the shared database limiter with hashed per-user keys", async () => {
    vi.stubEnv("RATE_LIMIT_SECRET", "test-secret");
    rpc.mockImplementation(async (_name, { p_checks }) => ({
      data: p_checks.map((_check, index) => ({
        ord: index + 1,
        allowed: false,
        retry_after_seconds: 120,
      })),
      error: null,
    }));

    const response = await assist();
    expect(response.status).toBe(429);
    expect(streamText).not.toHaveBeenCalled();

    const [name, { p_checks }] = rpc.mock.calls[0];
    expect(name).toBe("chat_rate_limit_hit");
    expect(p_checks.map(({ limit, window_seconds }) => [limit, window_seconds])).toEqual([
      [PER_MINUTE, 60],
      [PER_HOUR, 3600],
    ]);
    const keys = p_checks.map((check) => check.key);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) {
      expect(key).toMatch(/^ticket-assist-user-[mh]:[0-9a-f]{32}$/);
      expect(key).not.toContain(world.userId);
    }
  });

  it("falls back to the per-instance limit when the database limiter fails", async () => {
    vi.stubEnv("RATE_LIMIT_SECRET", "test-secret");
    vi.spyOn(console, "error").mockImplementation(() => {});
    rpc.mockResolvedValue({ data: null, error: { code: "08006", message: "down" } });

    await assistTimes(PER_MINUTE);
    expect((await assist()).status).toBe(429);
  });

  it("does not touch the limiter for a signed-out caller", async () => {
    vi.stubEnv("RATE_LIMIT_SECRET", "test-secret");
    world.authError = "UNAUTHORIZED";

    expect((await assist()).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });
});
