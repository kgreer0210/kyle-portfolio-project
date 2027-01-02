import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateText = vi.hoisted(() => vi.fn());

vi.mock("ai", () => ({
  generateText,
  Output: { object: (options: unknown) => options },
}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => "model" }),
}));

import { triageTicket } from "@/lib/ticketTriage";

const secret = "call me at 478-555-0123 about the invoice";

const input = {
  type: "request" as const,
  title: secret,
  description: secret,
  clientPriority: "normal" as const,
  clientCategory: null,
  organizationName: "Acme",
  billingType: null,
  attachmentNames: [],
};

function loggedText(spy: ReturnType<typeof vi.spyOn>) {
  return JSON.stringify(spy.mock.calls);
}

describe("triageTicket logging", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    generateText.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    errorSpy.mockRestore();
  });

  it("logs only the invalid field names when the model returns bad enums", async () => {
    generateText.mockResolvedValue({
      output: {
        summary: secret,
        suggested_priority: "whenever",
        priority_reasoning: secret,
        suggested_category: "website",
        category_confidence: "high",
        missing_info: [secret],
        clarifying_questions: [secret],
        work_scope: "minor",
        work_scope_reasoning: secret,
        likely_out_of_scope: false,
        scope_reasoning: secret,
      },
    });

    await expect(triageTicket(input)).resolves.toBe("failed");

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = loggedText(errorSpy);
    expect(logged).toContain("suggested_priority");
    expect(logged).not.toContain("478");
    expect(logged).not.toContain("invoice");
    expect(logged).not.toContain("whenever");
  });

  it("logs a content-free summary when the provider throws", async () => {
    const error = Object.assign(new Error(`Bad request: ${secret}`), {
      status: 400,
      responseBody: secret,
    });
    generateText.mockRejectedValue(error);

    await expect(triageTicket(input)).resolves.toBe("failed");

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = loggedText(errorSpy);
    expect(logged).toContain("400");
    expect(logged).not.toContain("478");
    expect(logged).not.toContain("invoice");
  });
});
