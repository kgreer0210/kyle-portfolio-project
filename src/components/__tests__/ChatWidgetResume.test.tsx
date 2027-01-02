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
  canContinue?: boolean;
  turnstileToken?: string;
  messages: Array<{ role: string; content: string }>;
}

/** A stand-in server: ended ids refuse writes, new ids need a token when gated. */
function installServer({ gated = false } = {}) {
  const ended = new Set<string>();
  const known = new Set<string>();
  const sent: Sent[] = [];
  const server = { ended, known, sent, failNext: null as null | (() => Response) };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Sent;
      if (url === "/api/chat/end") {
        ended.add(body.conversationId);
        return Response.json({ ok: true });
      }
      sent.push(body);
      if (ended.has(body.conversationId)) {
        return Response.json({ code: "conversation_ended", error: "This chat ended." }, { status: 409 });
      }
      if (server.failNext) {
        const fail = server.failNext;
        server.failNext = null;
        return fail();
      }
      if (gated && !known.has(body.conversationId) && !body.turnstileToken) {
        return Response.json({ code: "turnstile_required", error: "Check needed." }, { status: 403 });
      }
      known.add(body.conversationId);
      return new Response(`Reply ${sent.length}`);
    }),
  );
  return server;
}

function installTurnstile(mode: "ok" | "error" = "ok") {
  let count = 0;
  const api: TurnstileApi = {
    render: vi.fn((_container, options) => {
      count += 1;
      const token = `token-${count}`;
      setTimeout(() => (mode === "ok" ? options.callback(token) : options["error-callback"]?.("300030")), 0);
      return "widget-1";
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  window.turnstile = api;
  return api;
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

function open(siteKey?: string) {
  render(<ChatWidget turnstileSiteKey={siteKey} />);
  fireEvent.click(screen.getByRole("button", { name: /chat with my ai/i }));
}

const composer = () => screen.getByRole("textbox", { name: "Your message" });
function type(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /send message/i }));
}
const stored = () => JSON.parse(window.sessionStorage.getItem(KEY) ?? "{}");

beforeEach(() => {
  window.sessionStorage.clear();
  delete window.turnstile;
  document.head.innerHTML = "";
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ChatWidget after its conversation ended", () => {
  it("resends in a new conversation after a reload and keeps the history", async () => {
    const server = installServer();
    server.ended.add(OLD);
    restore();
    open();
    type("jane@example.com");

    await screen.findByText("Reply 2");
    expect(server.sent[0]).toMatchObject({ conversationId: OLD, canContinue: true });
    const next = server.sent[1];
    expect(next.conversationId).not.toBe(OLD);
    expect(next.continuedFrom).toBe(OLD);
    expect(next.messages.map((m) => m.content)).toEqual(["I need a booking app", "Tell me more", "jane@example.com"]);
    expect(screen.getByText("I need a booking app")).toBeInTheDocument();
    await waitFor(() => expect(stored()).toMatchObject({ conversationId: next.conversationId, continuedFrom: OLD }));
  });

  it("gets a fresh Turnstile token for the new conversation", async () => {
    const server = installServer({ gated: true });
    server.ended.add(OLD);
    installTurnstile();
    restore();
    open("site-key");
    type("One more thing");

    await screen.findByText("Reply 2");
    expect(server.sent[0].turnstileToken).toBeUndefined();
    expect(server.sent[1].turnstileToken).toBe("token-1");

    type("And another");
    await screen.findByText("Reply 3");
    expect(server.sent[2].conversationId).toBe(server.sent[1].conversationId);
    expect(server.sent[2].turnstileToken).toBeUndefined();
  });

  it("recovers after returning from the back-forward cache", async () => {
    const server = installServer({ gated: true });
    installTurnstile();
    open("site-key");
    fireEvent.change(screen.getByPlaceholderText(/short note/i), { target: { value: "I need a site" } });
    fireEvent.click(screen.getByRole("button", { name: /start the conversation/i }));
    await screen.findByText("Reply 1");

    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    type("I'm back");

    await screen.findByText("Reply 3");
    expect(server.sent[2]).toMatchObject({ continuedFrom: server.sent[0].conversationId, turnstileToken: "token-2" });
  });

  it("keeps the message when the security check fails", async () => {
    const server = installServer({ gated: true });
    server.ended.add(OLD);
    installTurnstile("error");
    restore();
    open("site-key");
    type("One more thing");

    await screen.findByRole("button", { name: /try the security check again/i });
    expect(composer()).toHaveValue("One more thing");
    expect(server.sent).toHaveLength(1);
  });

  it.each([
    ["rate limited", () => Response.json({ code: "rate_limited", error: "Wait." }, { status: 429 })],
    ["a server error", () => Response.json({ error: "Unavailable." }, { status: 500 })],
    [
      "a network error",
      () => {
        throw new TypeError("Load failed");
      },
    ],
  ])("keeps the message and the link after %s", async (_label, fail) => {
    const server = installServer();
    server.ended.add(OLD);
    server.failNext = fail;
    restore();
    open();
    type("One more thing");

    await waitFor(() => expect(composer()).toHaveValue("One more thing"));
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await screen.findByText("Reply 3");
    expect(server.sent[2]).toMatchObject({ conversationId: server.sent[1].conversationId, continuedFrom: OLD });
  });

  it("still runs the security check when reloaded before the continuation was accepted", async () => {
    const server = installServer({ gated: true });
    server.ended.add(OLD);
    installTurnstile("error");
    restore();
    open("site-key");
    type("One more thing");
    await screen.findByRole("button", { name: /try the security check again/i });
    cleanup();

    installTurnstile();
    open("site-key");
    type("One more thing");
    await screen.findByText("Reply 2");
    expect(server.sent[1]).toMatchObject({ continuedFrom: OLD, turnstileToken: "token-1" });
  });

  it("stays in the same conversation while it is open", async () => {
    const server = installServer();
    restore();
    open();
    type("One more thing");
    await screen.findByText("Reply 1");
    expect(server.sent).toHaveLength(1);
    expect(server.sent[0].continuedFrom).toBeUndefined();
  });
});
