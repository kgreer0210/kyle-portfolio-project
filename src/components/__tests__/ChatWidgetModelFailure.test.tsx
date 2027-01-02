// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatWidget from "@/components/ChatWidget";
import type { TurnstileApi } from "@/lib/turnstileClient";

const OLD = "3f2b8c1e-9d4a-4c7b-8e21-5a6f7b8c9d0e";
const KEY = "kygr_chat_state_v1";

interface Sent {
  conversationId: string;
  continuedFrom?: string;
  retry?: boolean;
  turnstileToken?: string;
  messages: Array<{ role: string; content: string }>;
}

const unavailable = () =>
  Response.json({ code: "model_unavailable", error: "Your message was saved, but I couldn't reply." }, { status: 502 });
const ended = () => Response.json({ code: "conversation_ended", error: "This chat ended." }, { status: 409 });

function cutOff(text: string) {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new TypeError("network error"));
        else controller.enqueue(new TextEncoder().encode(text));
        sent = true;
      },
    }),
  );
}

let sent: Sent[];
let replies: Array<(signal?: AbortSignal | null) => Response>;

beforeEach(() => {
  sent = [];
  replies = [];
  window.sessionStorage.clear();
  delete window.turnstile;
  document.head.innerHTML = "";
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === "/api/chat/end") return Response.json({ ok: true });
      sent.push(JSON.parse(String(init.body)) as Sent);
      return replies.shift()?.(init.signal) ?? new Response("Here is my answer");
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function installTurnstile() {
  let count = 0;
  const api: TurnstileApi = {
    render: vi.fn((_container, options) => {
      count += 1;
      const token = `token-${count}`;
      setTimeout(() => options.callback(token), 0);
      return "widget-1";
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  window.turnstile = api;
}

function open(siteKey?: string) {
  render(<ChatWidget turnstileSiteKey={siteKey} />);
  fireEvent.click(screen.getByRole("button", { name: /chat with my ai/i }));
}
function restore() {
  window.sessionStorage.setItem(
    KEY,
    JSON.stringify({
      conversationId: OLD,
      visitorName: "Jane",
      visitorEmail: null,
      messages: [
        { role: "user", content: "I need a booking app" },
        { role: "assistant", content: "Tell me more" },
      ],
    }),
  );
}
function start(text: string) {
  fireEvent.change(screen.getByPlaceholderText(/short note/i), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /start the conversation/i }));
}
const composer = () => screen.getByRole("textbox", { name: "Your message" });
function type(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /send message/i }));
}
const retryButton = () => screen.findByRole("button", { name: /try again/i });
const stored = () => JSON.parse(window.sessionStorage.getItem(KEY) ?? "{}");

describe("ChatWidget when the model fails", () => {
  it.each([
    ["a model failure", unavailable],
    ["an empty reply", () => new Response("")],
    ["a blank reply", () => new Response("  \n")],
    ["no body", () => new Response(null)],
    ["a cut-off reply", () => cutOff("Half an ans")],
  ])("keeps the saved message after %s and retries only the reply", async (_label, failure) => {
    replies.push(failure);
    open();
    start("I need a site");

    const retry = await retryButton();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/saved/i);
    expect(alert).not.toHaveTextContent(/network error|\(200\)/);
    expect(screen.getAllByText("I need a site")).toHaveLength(1);
    expect(composer()).toHaveValue("");
    expect(screen.queryByText("Half an ans")).not.toBeInTheDocument();

    fireEvent.click(retry);
    await screen.findByText("Here is my answer");
    expect(sent[0].retry).toBeUndefined();
    expect(sent[1]).toMatchObject({
      conversationId: sent[0].conversationId,
      retry: true,
      messages: [{ role: "user", content: "I need a site" }],
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByText("I need a site")).toHaveLength(1);
  });

  it("treats the security check as passed", async () => {
    installTurnstile();
    replies.push(unavailable);
    open("site-key");
    start("I need a site");
    fireEvent.click(await retryButton());
    await screen.findByText("Here is my answer");
    expect(sent[0].turnstileToken).toBe("token-1");
    expect(sent[1].turnstileToken).toBeUndefined();
  });

  it("keeps the message in the new conversation when recovery hits a model failure", async () => {
    installTurnstile();
    replies.push(ended, unavailable);
    restore();
    open("site-key");
    type("One more thing");

    const retry = await retryButton();
    expect(composer()).toHaveValue("");
    expect(screen.getAllByText("One more thing")).toHaveLength(1);
    await waitFor(() =>
      expect(stored()).toMatchObject({
        conversationId: sent[1].conversationId,
        continuedFrom: OLD,
        continuationPending: false,
      }),
    );

    fireEvent.click(retry);
    await screen.findByText("Here is my answer");
    expect(sent[2]).toMatchObject({ conversationId: sent[1].conversationId, retry: true });
    expect(sent[2].turnstileToken).toBeUndefined();
  });

  it("sends the message afresh when the conversation ended before the retry", async () => {
    installTurnstile();
    replies.push(unavailable, ended);
    restore();
    open("site-key");
    type("One more thing");
    fireEvent.click(await retryButton());

    await screen.findByText("Here is my answer");
    expect(sent[1]).toMatchObject({ conversationId: OLD, retry: true });
    expect(sent[2]).toMatchObject({ continuedFrom: OLD, turnstileToken: "token-1" });
    expect(sent[2].conversationId).not.toBe(OLD);
    expect(sent[2].retry).toBeUndefined();
    expect(screen.getAllByText("One more thing")).toHaveLength(1);
  });

  it("keeps the message and the retry when the retry is refused", async () => {
    replies.push(unavailable, () =>
      Response.json({ code: "rate_limited", error: "Please wait a minute." }, { status: 429 }),
    );
    restore();
    open();
    type("One more thing");
    fireEvent.click(await retryButton());

    await screen.findByText(/Please wait a minute/);
    expect(composer()).toHaveValue("");
    expect(screen.getAllByText("One more thing")).toHaveLength(1);
    fireEvent.click(await retryButton());
    await screen.findByText("Here is my answer");
    expect(sent[2].retry).toBe(true);
  });

  it("drops the retry once the visitor sends something new", async () => {
    replies.push(unavailable);
    restore();
    open();
    type("One more thing");
    await retryButton();
    type("Never mind");
    await screen.findByText("Here is my answer");
    expect(sent[1].retry).toBeUndefined();
    expect(screen.queryByRole("button", { name: /try again/i })).not.toBeInTheDocument();
  });

  it("shows no error when the visitor ends the chat mid-reply", async () => {
    replies.push(
      (signal) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("Partial"));
              signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
            },
          }),
        ),
    );
    restore();
    open();
    type("One more thing");
    await screen.findByText("Partial");
    fireEvent.click(screen.getByRole("button", { name: /start a new conversation/i }));
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /end conversation/i }));
    });
    fireEvent.click(await screen.findByRole("button", { name: /chat with my ai/i }));
    await screen.findByPlaceholderText(/short note/i);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /try again/i })).not.toBeInTheDocument();
  });
});
