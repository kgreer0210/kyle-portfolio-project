import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeChatDb } from "@/lib/chatDigestTesting";

const holder = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof createFakeChatDb> }));
const streamText = vi.hoisted(() =>
  vi.fn<(options: { system: string; onFinish: (r: { text: string }) => Promise<void> }) => unknown>(() => ({
    toTextStreamResponse: () => new Response("Hello from the assistant"),
  })),
);
const sendChatDigestEmail = vi.hoisted(() => vi.fn());
const scoreChatTranscript = vi.hoisted(() => vi.fn());

vi.mock("ai", () => ({ streamText }));
vi.mock("@openrouter/ai-sdk-provider", () => ({ createOpenRouter: () => ({ chat: () => "mock-model" }) }));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => holder.db.client }));
vi.mock("@/lib/notifications", () => ({ sendChatDigestEmail }));
vi.mock("@/lib/chatLeadScoring", () => ({ scoreChatTranscript }));

import { POST as chat } from "@/app/api/chat/route";
import { POST as end } from "@/app/api/chat/end/route";

const scoring = {
  intent: "ready_to_book",
  project_type: "web_app",
  project_fit_score: 90,
  seriousness_score: 90,
  budget_signal: "explicit_high",
  timeline: "asap",
  summary: "Needs a booking app.",
  recommended_action: "Reply today.",
  overall_score: 90,
  score_tier: "high",
};

let n = 0;
function post(path: string, body: unknown) {
  n += 1;
  return new NextRequest(`http://app.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": `198.18.${n >> 8}.${n & 255}` },
    body: JSON.stringify(body),
  });
}
const send = (conversationId: string, content: string, extra: Record<string, unknown> = {}) =>
  chat(post("/api/chat", { conversationId, messages: [{ role: "user", content }], canContinue: true, ...extra }));
const finish = (conversationId: string, extra: Record<string, unknown> = {}) =>
  end(post("/api/chat/end", { conversationId, status: "completed", ...extra }));

let db: ReturnType<typeof createFakeChatDb>;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  db = holder.db = createFakeChatDb();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "");
  vi.stubEnv("TURNSTILE_ALLOWED_HOSTNAMES", "");
  vi.stubEnv("RATE_LIMIT_SECRET", "");
  sendChatDigestEmail.mockReset().mockResolvedValue({ status: "sent" });
  scoreChatTranscript.mockReset().mockResolvedValue(scoring);
  streamText.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function enableTurnstile() {
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-key");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "secret-key");
  vi.stubEnv("TURNSTILE_ALLOWED_HOSTNAMES", "kygrsolutions.com");
  const verify = vi.fn(async () => Response.json({ success: true, action: "chat", hostname: "kygrsolutions.com" }));
  vi.stubGlobal("fetch", verify);
  return verify;
}

function openChat(fields = {}) {
  const c = db.addConversation(fields);
  db.addMessage(c.id, "I need a booking app");
  return c;
}

describe("writing to an ended conversation", () => {
  it("refuses the message and stores nothing", async () => {
    const c = openChat();
    db.endConversation(c.id);
    const response = await send(c.id, "Reach me at jane@example.com");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "conversation_ended" });
    expect(db.messages).toHaveLength(1);
    expect(c.visitor_email).toBeNull();
    expect(streamText).not.toHaveBeenCalled();
  });

  it("refuses when the conversation ends between the read and the write", async () => {
    const c = openChat();
    db.before.set("POST chat_conversations", () => db.endConversation(c.id));
    const response = await send(c.id, "Reach me at jane@example.com");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "conversation_ended" });
    expect(db.messages).toHaveLength(1);
    expect(c.visitor_email).toBeNull();
    expect(streamText).not.toHaveBeenCalled();
  });

  it("refuses when it ends just before the message is stored", async () => {
    const c = openChat();
    db.before.set("POST chat_messages", () => db.endConversation(c.id));
    const response = await send(c.id, "One more thing");
    expect(response.status).toBe(409);
    expect(db.messages).toHaveLength(1);
    expect(streamText).not.toHaveBeenCalled();
  });

  it("gives an older widget a code that puts the message back", async () => {
    const c = openChat();
    db.endConversation(c.id);
    const response = await send(c.id, "One more thing", { canContinue: undefined });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "storage_unavailable" });
    expect(db.messages).toHaveLength(1);
  });

  it("answers before spending a Turnstile token", async () => {
    const verify = enableTurnstile();
    const c = openChat();
    db.endConversation(c.id);
    const response = await send(c.id, "One more thing", { turnstileToken: "tok" });
    expect(await response.json()).toMatchObject({ code: "conversation_ended" });
    expect(verify).not.toHaveBeenCalled();
  });

  it("drops a reply that finishes after the conversation ended, without an error", async () => {
    const c = openChat();
    await send(c.id, "One more thing");
    db.endConversation(c.id);
    await streamText.mock.calls[0][0].onFinish({ text: "Late reply" });
    expect(db.messages.map((m) => m.content)).not.toContain("Late reply");
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("continuing in a new conversation", () => {
  it("carries over the contact details and context into the next digest", async () => {
    const first = openChat({ visitor_email: "jane@example.com", visitor_phone: "+14045550199" });
    db.endConversation(first.id);
    const next = randomUUID();
    const response = await send(next, "Next week works", { continuedFrom: first.id });
    expect(response.status).toBe(200);
    expect(db.find(next)).toMatchObject({
      continued_from: first.id,
      visitor_email: "jane@example.com",
      visitor_phone: "+14045550199",
    });
    expect(streamText.mock.calls[0][0].system).toMatch(/Contact details on file: email and phone\./);

    await finish(next);
    expect(sendChatDigestEmail.mock.calls[0][0]).toMatchObject({
      conversationId: next,
      visitorEmail: "jane@example.com",
      visitorPhone: "+14045550199",
      transcript: [
        { role: "user", content: "I need a booking app" },
        { role: "user", content: "Next week works" },
      ],
    });
  });

  it("still requires Turnstile", async () => {
    enableTurnstile();
    const first = openChat({ turnstile_state: "verified", visitor_email: "jane@example.com" });
    db.endConversation(first.id);
    const next = randomUUID();
    const response = await send(next, "Next week works", { continuedFrom: first.id });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "turnstile_required" });
    expect(db.find(next)).toBeUndefined();
  });

  it("ignores a predecessor that is still open or unknown", async () => {
    const open = openChat({ visitor_email: "jane@example.com" });
    for (const continuedFrom of [open.id, randomUUID()]) {
      const next = randomUUID();
      expect((await send(next, "Hello", { continuedFrom })).status).toBe(200);
      expect(db.find(next)).toMatchObject({ continued_from: null, visitor_email: null });
    }
  });
});

describe("ending a conversation", () => {
  it("answers 503 when the claim fails", async () => {
    const c = openChat();
    db.failing.add("rpc finalize_chat_conversation");
    db.failing.add("PATCH chat_conversations");
    const response = await finish(c.id);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "storage_unavailable" });
    expect(JSON.stringify(errors.mock.calls)).not.toContain("jane@example.com");
  });

  it("includes a message stored just before the claim", async () => {
    const c = openChat();
    const late = () => {
      db.addMessage(c.id, "jane@example.com");
      c.visitor_email = "jane@example.com";
    };
    db.before.set("rpc finalize_chat_conversation", late);
    db.before.set("PATCH chat_conversations", late);
    await finish(c.id);
    const digest = sendChatDigestEmail.mock.calls[0][0];
    expect(digest.visitorEmail).toBe("jane@example.com");
    expect(digest.transcript).toHaveLength(2);
    expect(c.visitor_email).toBe("jane@example.com");
  });

  it("sends once, with the stored end time and an idempotency key", async () => {
    const c = openChat();
    const response = await finish(c.id, { visitorName: " Jane ", visitorEmail: "jane@example.com" });
    expect(await response.json()).toMatchObject({ ok: true, scored: true, digest: "sent" });
    const [digest, options] = sendChatDigestEmail.mock.calls[0];
    expect(digest).toMatchObject({ visitorName: "Jane", visitorEmail: "jane@example.com", endedAt: c.ended_at });
    expect(options).toMatchObject({ idempotencyKey: `chat-digest/${c.id}` });
    expect(await (await finish(c.id)).json()).toEqual({ ok: true, alreadyEnded: true });
    expect(sendChatDigestEmail).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed digest queued", async () => {
    const c = openChat();
    sendChatDigestEmail.mockResolvedValue({ status: "failed", error: "timeout" });
    const response = await finish(c.id);
    expect(await response.json()).toMatchObject({ ok: true, digest: "pending" });
    expect(db.digestOf(c.id)).toMatchObject({ status: "pending", last_error: "timeout", scoring });
  });

  it("abandons an empty conversation without a digest", async () => {
    const c = db.addConversation();
    expect(await (await finish(c.id)).json()).toEqual({ ok: true, scored: false });
    expect(c.status).toBe("abandoned");
    expect(sendChatDigestEmail).not.toHaveBeenCalled();
  });

  it("tolerates malformed optional fields", async () => {
    const c = openChat();
    const response = await finish(c.id, { status: "bogus", visitorName: 5, visitorEmail: {} });
    expect(response.status).toBe(200);
    expect(c.status).toBe("completed");
  });
});
