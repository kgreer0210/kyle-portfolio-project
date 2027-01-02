import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollContactTier } from "@/lib/contactTierPolling";

const REF = "3f2b8c1e-9d4a-4c7b-8e21-5a6f7b8c9d0e";
const INTERVAL = 1500;
const MAX_POLLS = 14;

type Answer = (signal: AbortSignal) => Response | Promise<Response>;

const high: Answer = () => Response.json({ tier: "high" });
const pending: Answer = () => Response.json({ tier: null });
const unavailable: Answer = () => Response.json({ error: "Tier unavailable" }, { status: 503 });
const status =
  (code: number): Answer =>
  () =>
    new Response("error", { status: code });
const offline: Answer = () => {
  throw new TypeError("Failed to fetch");
};
const garbled: Answer = () => new Response("<html>");
/** Hangs until aborted, then rejects the way fetch does. */
const hanging: Answer = (signal) =>
  new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  });

function serve(...answers: Answer[]) {
  let calls = 0;
  const fetchMock = vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    return answer(init.signal);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function start() {
  const controller = new AbortController();
  const settled = vi.fn();
  const result = pollContactTier(REF, controller.signal);
  void result.then(settled);
  return { controller, settled, result };
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("pollContactTier", () => {
  it.each<[string, Answer]>([
    ["a 503", unavailable],
    ["a 500", status(500)],
    ["a 502", status(502)],
    ["a 408", status(408)],
    ["a 429", status(429)],
    ["a network error", offline],
    ["an unreadable body", garbled],
  ])("keeps asking after %s", async (_name, failure) => {
    const fetchMock = serve(failure, pending, high);
    const { result } = start();
    await wait(INTERVAL * 3);
    expect(await result).toBe("high");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each<[string, Answer]>([
    ["server errors", unavailable],
    ["network errors", offline],
  ])("gives up within the usual budget after repeated %s", async (_name, failure) => {
    const fetchMock = serve(failure);
    const { settled } = start();
    await wait(INTERVAL * (MAX_POLLS - 1));
    expect(settled).not.toHaveBeenCalled();
    await wait(INTERVAL);
    expect(settled).toHaveBeenCalledWith(null);
    await wait(INTERVAL * MAX_POLLS);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_POLLS);
  });

  it("stops at once on a rejected reference", async () => {
    const fetchMock = serve(() => Response.json({ error: "Invalid reference" }, { status: 400 }), high);
    const { result } = start();
    await wait(INTERVAL * 3);
    expect(await result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops at once when an in-flight request is aborted", async () => {
    const fetchMock = serve(hanging, high);
    const { controller, settled } = start();
    await wait(INTERVAL);
    controller.abort();
    await wait(0);
    expect(settled).toHaveBeenCalledWith(null);
    await wait(INTERVAL * MAX_POLLS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops at once when a failure arrives after an abort", async () => {
    let answer: (response: Response) => void = () => {};
    const fetchMock = serve(() => new Promise<Response>((resolve) => (answer = resolve)), high);
    const { controller, settled } = start();
    await wait(INTERVAL);
    controller.abort();
    answer(Response.json({ error: "Tier unavailable" }, { status: 503 }));
    await wait(0);
    expect(settled).toHaveBeenCalledWith(null);
    await wait(INTERVAL * MAX_POLLS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops when aborted while waiting to retry", async () => {
    const fetchMock = serve(unavailable, high);
    const { controller, result } = start();
    await wait(INTERVAL);
    controller.abort();
    await wait(INTERVAL * MAX_POLLS);
    expect(await result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
