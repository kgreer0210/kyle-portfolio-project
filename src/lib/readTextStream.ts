/** A model stream that ended without text or broke partway. */
export class TextStreamError extends Error {
  constructor(
    readonly reason: "empty" | "interrupted",
    /** What arrived before the stream broke. */
    readonly partial: string,
  ) {
    super(`Text stream ${reason}`);
    this.name = "TextStreamError";
  }
}

/**
 * Read a plain-text streaming response from a model route
 * (`modelTextStreamResponse`), calling `onText` with the accumulated text as
 * chunks arrive. Rejects with `TextStreamError` when no text arrives or the
 * stream breaks, and with the original error when `signal` aborted it.
 */
export async function readTextStream(
  response: Response,
  onText: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!response.body) {
    throw new TextStreamError("empty", "");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let accumulated = "";

  while (true) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new TextStreamError(accumulated.trim() ? "interrupted" : "empty", accumulated);
    }
    if (chunk.done) break;
    accumulated += decoder.decode(chunk.value, { stream: true });
    onText(accumulated);
  }

  accumulated += decoder.decode();
  if (!accumulated.trim() && !signal?.aborted) {
    throw new TextStreamError("empty", "");
  }
  return accumulated;
}
