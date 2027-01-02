import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateText = vi.hoisted(() => vi.fn());
vi.mock("ai", () => ({
  generateText,
  Output: { object: (options: unknown) => options },
}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => "model" }),
}));

import { qualifyLead } from "@/lib/leadQualification";

const input = {
  name: "Jane",
  email: "jane@example.com",
  subject: "Web app",
  message: "I need a booking site.",
};

beforeEach(() => {
  generateText.mockReset();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("qualifyLead", () => {
  it("gives up and aborts when the model hangs", async () => {
    vi.useFakeTimers();
    generateText.mockReturnValue(new Promise(() => {}));
    let settled: unknown = "pending";
    void qualifyLead(input).then((value) => {
      settled = value;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBeNull();
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(true);
  });

  it("logs a model failure without the visitor's content", async () => {
    generateText.mockRejectedValue(
      Object.assign(new Error("bad request for jane@example.com"), {
        requestBodyValues: { prompt: input.message },
      }),
    );
    expect(await qualifyLead(input)).toBeNull();
    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.flat().some((arg) => arg instanceof Error)).toBe(false);
    expect(JSON.stringify(calls)).not.toContain("jane@example.com");
  });
});
