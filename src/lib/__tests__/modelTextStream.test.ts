import { inspect } from "node:util";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { streamText } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelTextStreamResponse } from "@/lib/modelTextStream";
import {
  DONE_EVENT,
  errorEvent,
  finishEvent,
  refusalResponse,
  replyResponse,
  sseResponse,
  textEvent,
} from "@/lib/openRouterTesting";
import { SafeOperationError } from "@/lib/safeError";

const PROMPT = "my private prompt jane@example.com";
const PROVIDER_TEXT = "provider echoed jane@example.com";

let errors: ReturnType<typeof vi.spyOn>;
const logged = () => inspect(errors.mock.calls, { depth: 10 });

beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const unavailable = () => Response.json({ error: "unavailable" }, { status: 502 });
const expectUnavailable = async (pending: Promise<Response>) => expect((await pending).status).toBe(502);

function respond(
  replies: Array<() => Response>,
  { maxRetries = 0, onFinish }: { maxRetries?: number; onFinish?: (text: string) => Promise<void> } = {},
) {
  const fetch = vi.fn(async () => (replies.length > 1 ? replies.shift()! : replies[0])());
  const model = createOpenRouter({ apiKey: "test-key", fetch }).chat("test/model");
  return modelTextStreamResponse({
    operation: "test_stream",
    unavailable,
    headers: { "X-Test": "kept" },
    generate: (callbacks) =>
      streamText({
        model,
        prompt: PROMPT,
        maxRetries,
        ...callbacks,
        onFinish: async ({ text }) => onFinish?.(text),
      }),
  });
}

async function readUntilFailure(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text, failure: null };
      text += decoder.decode(value, { stream: true });
    }
  } catch (failure) {
    return { text, failure };
  }
}

describe("modelTextStreamResponse", () => {
  it("streams the reply with the SDK's headers and waits for onFinish", async () => {
    let saved = "";
    const response = await respond([() => replyResponse("\n", "Hello", " there")], {
      onFinish: async (text) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        saved = text;
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("x-test")).toBe("kept");
    expect(await response.text()).toBe("\nHello there");
    expect(saved).toBe("\nHello there");
    expect(errors).not.toHaveBeenCalled();
  });

  it("answers as soon as the first text arrives", async () => {
    const response = await respond([() => sseResponse([textEvent("Hello")], "hang")]);
    const { value } = await response.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("Hello");
  });

  it.each([
    ["an HTTP refusal", () => refusalResponse(PROVIDER_TEXT)],
    ["an error inside the stream", () => sseResponse([errorEvent(PROVIDER_TEXT), DONE_EVENT])],
    ["a dropped connection", () => sseResponse([], "drop")],
    ["a failed fetch", () => { throw new TypeError(PROVIDER_TEXT); }],
  ])("rejects and logs only a summary after %s", async (_label, reply) => {
    await expectUnavailable(respond([reply]));
    expect(errors).toHaveBeenCalledTimes(1);
    expect(logged()).toContain("test_stream");
    expect(logged()).not.toContain("jane@example.com");
  });

  it.each([
    ["no text", () => replyResponse()],
    ["only whitespace", () => replyResponse(" ", "\n")],
  ])("rejects a reply with %s", async (_label, reply) => {
    await expectUnavailable(respond([reply]));
    expect(errors).toHaveBeenCalledTimes(1);
  });

  const busy = () =>
    Response.json({ error: { code: 503, message: PROVIDER_TEXT } }, { status: 503, headers: { "retry-after-ms": "1" } });

  it("logs the provider's status, also after retries run out", async () => {
    await expectUnavailable(respond([() => refusalResponse()]));
    expect(errors.mock.calls[0]).toContainEqual(expect.objectContaining({ status: 402 }));

    await expectUnavailable(respond([busy], { maxRetries: 1 }));
    expect(errors.mock.calls[1]).toContainEqual(expect.objectContaining({ status: 503 }));
    expect(logged()).not.toContain("jane@example.com");
  });

  it("succeeds when the SDK's own retry recovers", async () => {
    const response = await respond([busy, () => replyResponse("Hello")], {
      maxRetries: 1,
    });
    expect(await response.text()).toBe("Hello");
    expect(errors).not.toHaveBeenCalled();
  });

  it.each([
    ["an error event", () => sseResponse([textEvent("Hello"), errorEvent(PROVIDER_TEXT), DONE_EVENT])],
    ["an error event repeated in a later chunk", () =>
      sseResponse([textEvent("Hello"), errorEvent(PROVIDER_TEXT), finishEvent("error"), DONE_EVENT])],
    ["a dropped connection", () => sseResponse([textEvent("Hello")], "drop")],
  ])("breaks the stream after %s mid-reply, once onFinish has run", async (_label, reply) => {
    let saved = "";
    const response = await respond([reply], {
      onFinish: async (text) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        saved = text;
      },
    });
    const { text, failure } = await readUntilFailure(response);
    expect(text).toBe("Hello");
    expect(failure).toBeInstanceOf(SafeOperationError);
    expect(inspect(failure)).not.toContain("jane@example.com");
    expect(saved).toBe("Hello");
    expect(errors).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain("jane@example.com");
  });

  it("keeps a reply that finished normally after one unreadable event", async () => {
    const response = await respond([
      () => sseResponse([textEvent("Hello"), "data: {broken\n\n", textEvent(" there"), finishEvent(), DONE_EVENT]),
    ]);
    expect(await response.text()).toBe("Hello there");
  });

  it("passes cancellation on to the SDK stream", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("Hello")),
      cancel,
    });
    const response = await modelTextStreamResponse({
      operation: "test_stream",
      unavailable,
      generate: () => ({ toTextStreamResponse: () => new Response(body) }),
    });
    await response.body!.cancel("gone");
    expect(cancel).toHaveBeenCalledWith("gone");
  });

  it("answers unavailable when starting the stream throws", async () => {
    await expectUnavailable(
      modelTextStreamResponse({
        operation: "test_stream",
        unavailable,
        generate: () => {
          throw new Error(PROVIDER_TEXT);
        },
      }),
    );
    expect(errors).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain("jane@example.com");
  });

  it("breaks the stream with a content-free error when the source throws", async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new Error(PROVIDER_TEXT));
        else controller.enqueue(new TextEncoder().encode("Hello"));
        sent = true;
      },
    });
    const response = await modelTextStreamResponse({
      operation: "test_stream",
      unavailable,
      generate: () => ({ toTextStreamResponse: () => new Response(body) }),
    });
    const { failure } = await readUntilFailure(response);
    expect(failure).toBeInstanceOf(SafeOperationError);
    expect(logged()).not.toContain("jane@example.com");
  });
});
