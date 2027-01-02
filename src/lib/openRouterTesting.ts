/**
 * Test double for OpenRouter's chat completions endpoint. The real AI SDK and
 * OpenRouter provider run against it, so tests see what they really do with
 * each response. Event shapes follow OpenRouter's streaming and error docs.
 */

const base = { id: "gen-test", model: "test/model", created: 1, object: "chat.completion.chunk" };
const event = (fields: Record<string, unknown>) => `data: ${JSON.stringify({ ...base, ...fields })}\n\n`;

export const textEvent = (content: string) =>
  event({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] });

export const finishEvent = (reason = "stop") =>
  event({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });

/** An error OpenRouter reports inside a 200 stream. */
export const errorEvent = (message = "Provider disconnected unexpectedly", code: string | number = "server_error") =>
  event({
    error: { code, message, metadata: { error_type: "provider_unavailable" } },
    choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
  });

export const DONE_EVENT = "data: [DONE]\n\n";

/** A streamed 200. `end` picks what happens after the last event. */
export function sseResponse(events: string[], end: "close" | "drop" | "hang" = "close"): Response {
  const encoder = new TextEncoder();
  const queue = [...events];
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const next = queue.shift();
      if (next !== undefined) controller.enqueue(encoder.encode(next));
      else if (end === "drop") controller.error(new TypeError("terminated"));
      else if (end === "hang") await new Promise(() => {});
      else controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

export const replyResponse = (...chunks: string[]) =>
  sseResponse([...chunks.map(textEvent), finishEvent(), DONE_EVENT]);

/** An HTTP refusal. 402 is not retried by the SDK. */
export const refusalResponse = (message = "Insufficient credits", status = 402) =>
  Response.json({ error: { code: status, message } }, { status });
