import { inspect } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { scoreChatTranscript } from "@/lib/chatLeadScoring";
import { refusalResponse } from "@/lib/openRouterTesting";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("logs a model failure without the visitor's transcript", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  const fetch = vi.fn(async () => refusalResponse("echoed jane@example.com"));
  vi.stubGlobal("fetch", fetch);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  const messages = [{ role: "user" as const, content: "Reach me at jane@example.com" }];
  expect(await scoreChatTranscript(messages, { name: "Jane", email: null })).toBeNull();

  expect(fetch).toHaveBeenCalled();
  expect(errors).toHaveBeenCalledTimes(1);
  expect(inspect(errors.mock.calls, { depth: 10 })).not.toContain("jane@example.com");
});
