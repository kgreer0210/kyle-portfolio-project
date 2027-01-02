import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeChatDb } from "@/lib/chatDigestTesting";
import { DONE_EVENT, errorEvent, refusalResponse, replyResponse, sseResponse, textEvent } from "@/lib/openRouterTesting";

// The three streaming AI routes, run against the real AI SDK with OpenRouter faked.
const world = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => world.client }));
vi.mock("@/lib/api-auth", () => ({
  requireApiClientUser: async () => ({}),
  requireApiAdminUser: async () => ({}),
}));

import { POST as draft } from "@/app/api/admin/tickets/[ticketId]/draft-reply/route";
import { POST as chat } from "@/app/api/chat/route";
import { POST as assist } from "@/app/api/crm/tickets/assist/route";

const SECRET = "private words from jane@example.com";
const TICKET = "9a8b7c6d-1111-4222-8333-444455556666";

let db: ReturnType<typeof createFakeChatDb>;
let reply: () => Response;
let modelCalls: number;
let errors: ReturnType<typeof vi.spyOn>;
let n = 0;

function post(path: string, body: unknown) {
  n += 1;
  return new NextRequest(`http://app.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": `198.19.${n >> 8}.${n & 255}` },
    body: JSON.stringify(body),
  });
}
const messages = [{ role: "user", content: SECRET }];
const sendChat = (conversationId: string, extra: Record<string, unknown> = {}) =>
  chat(post("/api/chat", { conversationId, messages, canContinue: true, ...extra }));

function useTicketDb() {
  const ticket = { id: TICKET, title: "Footer", description: SECRET, status: "open", organizations: { name: "Acme" } };
  world.client = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: ticket }),
          order: async () => ({ data: [] }),
        }),
      }),
    }),
  };
}

const routes: Array<[string, () => Promise<Response>]> = [
  ["/api/chat", () => sendChat(randomUUID())],
  ["/api/crm/tickets/assist", () => assist(post("/api/crm/tickets/assist", { messages }))],
  ["draft-reply", () => {
    useTicketDb();
    return draft(post(`/api/admin/tickets/${TICKET}/draft-reply`, {}), { params: Promise.resolve({ ticketId: TICKET }) });
  }],
];

beforeEach(() => {
  db = createFakeChatDb();
  world.client = db.client;
  modelCalls = 0;
  reply = () => replyResponse("Hello", " there");
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "");
  vi.stubEnv("TURNSTILE_ALLOWED_HOSTNAMES", "");
  vi.stubEnv("RATE_LIMIT_SECRET", "");
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "openrouter.ai") throw new Error(`unexpected fetch to ${url.hostname}`);
    modelCalls += 1;
    return reply();
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(routes)("%s", (_name, call) => {
  it("streams the model's reply", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("Hello there");
  });

  it.each([
    ["refuses", () => refusalResponse(SECRET)],
    ["returns nothing", () => replyResponse()],
  ])("answers with a JSON error when the model %s", async (_label, failure) => {
    reply = failure;
    const response = await call();
    expect(modelCalls).toBe(1);
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.json();
    expect(body.error).toEqual(expect.any(String));
    expect(JSON.stringify(body)).not.toContain("jane@example.com");
    expect(errors).toHaveBeenCalledTimes(1);
    expect(inspect(errors.mock.calls, { depth: 10 })).not.toContain("jane@example.com");
  });

  it("breaks the stream when the model fails mid-reply", async () => {
    reply = () => sseResponse([textEvent("Hello"), errorEvent(SECRET), DONE_EVENT]);
    const response = await call();
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
  });
});

describe("/api/chat after a model failure", () => {
  const stored = () => db.messages.map((m) => [m.role, m.content]);

  it("keeps its conversation header on success and stores the reply", async () => {
    const id = randomUUID();
    const response = await sendChat(id);
    expect(response.headers.get("x-conversation-id")).toBe(id);
    await response.text();
    expect(stored()).toEqual([["user", SECRET], ["assistant", "Hello there"]]);
  });

  it("says the message was saved and retries the reply without storing it again", async () => {
    const id = randomUUID();
    reply = () => refusalResponse();
    const failed = await sendChat(id);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ code: "model_unavailable" });
    expect(stored()).toEqual([["user", SECRET]]);

    reply = () => replyResponse("Back again");
    const retried = await sendChat(id, { retry: true });
    expect(await retried.text()).toBe("Back again");
    expect(stored()).toEqual([["user", SECRET], ["assistant", "Back again"]]);
  });

  it("does not store the message again after a reply was cut off", async () => {
    const c = db.addConversation();
    db.addMessage(c.id, SECRET);
    db.addMessage(c.id, "Hel", "assistant");
    await (await sendChat(c.id, { retry: true })).text();
    expect(stored().filter(([role]) => role === "user")).toHaveLength(1);
  });

  it("still stores a retried message that was never saved", async () => {
    const c = db.addConversation();
    db.addMessage(c.id, "Something else");
    await (await sendChat(c.id, { retry: true })).text();
    await (await sendChat(randomUUID(), { retry: true })).text();
    expect(stored().filter(([, content]) => content === SECRET)).toHaveLength(2);
  });

  it("stores a repeated message that is not a retry", async () => {
    const c = db.addConversation();
    db.addMessage(c.id, SECRET);
    await (await sendChat(c.id)).text();
    expect(stored().filter(([role]) => role === "user")).toHaveLength(2);
  });

  it("refuses a retry in an ended conversation", async () => {
    const c = db.addConversation();
    db.addMessage(c.id, SECRET);
    db.endConversation(c.id);
    const response = await sendChat(c.id, { retry: true });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "conversation_ended" });
  });

  it("answers storage_unavailable when the saved message can't be read", async () => {
    const c = db.addConversation();
    db.addMessage(c.id, SECRET);
    db.failing.add("GET chat_messages");
    const response = await sendChat(c.id, { retry: true });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "storage_unavailable" });
    expect(modelCalls).toBe(0);
  });
});
