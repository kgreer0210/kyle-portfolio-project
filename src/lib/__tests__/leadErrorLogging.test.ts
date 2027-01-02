import { format } from "node:util";
import { APICallError } from "ai";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ generateText: vi.fn(), insert: vi.fn() }));

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: mocks.generateText,
}));
vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({
    from: () => ({
      insert: () => ({ select: () => ({ single: mocks.insert }) }),
    }),
  }),
}));

import { POST } from "@/app/api/contact/route";
import { scoreChatTranscript } from "@/lib/chatLeadScoring";
import { qualifyLead } from "@/lib/leadQualification";
import { sendContactLeadDiscord } from "@/lib/notifications";

// Synthetic data only.
const lead = {
  name: "Test Visitor",
  email: "visitor@example.com",
  subject: "Web app",
  message: "synthetic visitor message",
};
const WEBHOOK_TOKEN = "synthetic-webhook-token";

function providerError() {
  return new APICallError({
    message: `Rejected input: ${lead.message}`,
    url: "https://openrouter.ai/api/v1/chat/completions",
    requestBodyValues: { prompt: `${lead.email} ${lead.message}` },
    statusCode: 400,
    responseBody: lead.message,
    isRetryable: false,
  });
}

describe("lead error logging", () => {
  let logged: unknown[][];

  beforeEach(() => {
    logged = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("DISCORD_WEBHOOK_URL", `https://discord.com/api/webhooks/123/${WEBHOOK_TOKEN}`);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected fetch")));
    mocks.generateText.mockReset().mockRejectedValue(providerError());
    mocks.insert.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function expectOnlySummary(label: string, summary: Record<string, unknown>) {
    expect(logged).toHaveLength(1);
    const text = format(...logged[0]);
    for (const secret of [lead.email, lead.message, WEBHOOK_TOKEN]) expect(text).not.toContain(secret);
    expect(logged[0]).toEqual([label, summary]);
  }

  it("logs a summary when the Discord webhook call fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError(`Failed to parse URL from discord.com/api/webhooks/123/${WEBHOOK_TOKEN}`)),
    );
    await sendContactLeadDiscord({ ...lead, qualification: null });
    expectOnlySummary("Failed to send contact lead Discord notification:", { name: "TypeError" });
  });

  it("logs a summary when lead qualification fails", async () => {
    await expect(qualifyLead(lead)).resolves.toBeNull();
    expectOnlySummary("Lead qualification failed:", { name: "AI_APICallError" });
  });

  it("logs a summary when chat lead scoring fails", async () => {
    await expect(
      scoreChatTranscript([{ role: "user", content: lead.message }], { name: lead.name, email: lead.email }),
    ).resolves.toBeNull();
    expectOnlySummary("Chat lead scoring failed:", { name: "AI_APICallError" });
  });

  it("logs a summary when a contact lead can't be saved", async () => {
    mocks.insert.mockResolvedValue({
      data: null,
      error: {
        code: "23514",
        message: 'new row for relation "contact_leads" violates check constraint',
        details: `Failing row contains (${lead.email}, ${lead.message}).`,
        hint: null,
      },
    });
    const response = await POST(
      new NextRequest("https://www.kygrsolutions.com/api/contact", {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.7" },
        body: JSON.stringify(lead),
      }),
    );
    expect(response.status).toBe(500);
    expectOnlySummary("Failed to persist contact lead:", { name: "object", code: "23514" });
  });
});
