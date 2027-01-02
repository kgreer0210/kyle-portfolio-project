import { errorSummary, SafeOperationError, type ErrorSummary } from "@/lib/safeError";

/** Callbacks the caller spreads into its `streamText` options. */
export interface ModelStreamCallbacks {
  onError: (event: { error: unknown }) => void;
  onStepEnd: (event: { finishReason: string }) => void;
}

interface ModelStreamResult {
  toTextStreamResponse(init?: ResponseInit): Response;
}

/**
 * The SDK's errors carry the prompt (`requestBodyValues`) and the provider's
 * reply, so only the class, status and code are kept. A RetryError keeps the
 * status on `lastError`.
 */
function modelErrorSummary(operation: string, error: unknown): ErrorSummary {
  const summary: ErrorSummary = { ...errorSummary(error), operation };
  const outer = (error ?? {}) as { statusCode?: unknown; lastError?: unknown };
  const inner = (outer.lastError ?? {}) as { statusCode?: unknown };
  const status = outer.statusCode ?? inner.statusCode;
  if (typeof status === "number" && Number.isInteger(status)) summary.status = status;
  const code = summary.code ?? errorSummary(outer.lastError).code;
  if (code) summary.code = code;
  return summary;
}

/**
 * A plain-text streaming response from `streamText` that fails visibly.
 *
 * `streamText` reports provider failures inside the stream, so its own
 * response is a 200 with an empty or cut-off body. This waits for the first
 * text before answering: without any it returns `unavailable()`. A failure
 * after that breaks the stream once the SDK has finished (so `onFinish`
 * still runs), and the reader's `read()` rejects.
 */
export async function modelTextStreamResponse({
  operation,
  headers,
  generate,
  unavailable,
}: {
  /** Names the route in logs. */
  operation: string;
  headers?: Record<string, string>;
  generate: (callbacks: ModelStreamCallbacks) => ModelStreamResult;
  unavailable: () => Response;
}): Promise<Response> {
  let failed = false;
  let finishReason: string | undefined;
  const fail = (error: unknown) => {
    failed = true;
    console.error("[model-stream] failed", modelErrorSummary(operation, error));
  };

  let response: Response;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  const buffered: Uint8Array[] = [];
  try {
    const result = generate({
      onError: ({ error }) => fail(error),
      onStepEnd: (event) => {
        finishReason = event.finishReason;
      },
    });
    response = result.toTextStreamResponse(headers ? { headers } : undefined);
    if (!response.body) throw new SafeOperationError(operation, "empty");
    reader = response.body.getReader();

    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (!failed) fail(new SafeOperationError(operation, "empty"));
        return unavailable();
      }
      buffered.push(value);
      if (decoder.decode(value, { stream: true }).trim()) break;
    }
  } catch (error) {
    fail(error);
    return unavailable();
  }

  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (!done) {
          controller.enqueue(value);
          return;
        }
      } catch (error) {
        fail(error);
        finishReason = undefined;
      }
      // The provider skips an event it can't parse; a reply that still
      // finished normally is kept.
      if (failed && finishReason !== "stop" && finishReason !== "length") {
        controller.error(new SafeOperationError(operation, "interrupted"));
      } else {
        controller.close();
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason);
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
