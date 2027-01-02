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
const world = vi.hoisted(() => ({ userId: "user-0", userCount: 0 }));

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText,
}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => "mock-model" }),
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiClientUser: async () => ({
    user: { id: world.userId },
    profile: { id: world.userId, email: "jane@acme.com", role: "client" },
    membership: { organization_id: "org-1", organizations: { name: "Acme" } },
  }),
}));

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
