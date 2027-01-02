import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeChatDb } from "@/lib/chatDigestTesting";

const holder = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof createFakeChatDb> }));
const sendChatDigestEmail = vi.hoisted(() => vi.fn());
const scoreChatTranscript = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => holder.db.client }));
vi.mock("@/lib/notifications", () => ({ sendChatDigestEmail }));
vi.mock("@/lib/chatLeadScoring", () => ({ scoreChatTranscript }));

import { POST } from "@/app/api/chat/end/route";
import { MAX_DIGEST_ATTEMPTS, sweepChatDigests } from "@/lib/chatDigestDelivery";

const HOUR = 60 * 60 * 1000;
const scoring = { summary: "Needs an app.", overall_score: 80, score_tier: "high" };
let db: ReturnType<typeof createFakeChatDb>;
let errors: ReturnType<typeof vi.spyOn>;

const sweep = () => sweepChatDigests({ deadline: Date.now() + 60_000 });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const finish = (conversationId: string, visitorEmail: unknown = "jane@example.com") =>
  POST(
    new NextRequest("http://app.test/api/chat/end", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId, status: "completed", visitorName: "Other", visitorEmail }),
    }),
  );

function chat(fields = {}) {
  const c = db.addConversation({ visitor_name: "Jane", ...fields });
  db.addMessage(c.id, "I need a booking app");
  return c;
}

async function swept(fields = {}) {
  const c = chat(fields);
  later(2 * HOUR);
  await sweep();
  expect(c.status).toBe("completed");
  return c;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
  db = holder.db = createFakeChatDb();
  sendChatDigestEmail.mockReset().mockResolvedValue({ status: "sent" });
  scoreChatTranscript.mockReset().mockResolvedValue(scoring);
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an email left after the conversation ended", () => {
  it("is recorded and sent to Kyle once, under its own idempotency key", async () => {
    const c = await swept();
    const response = await finish(c.id);
    expect(await response.json()).toEqual({ ok: true, alreadyEnded: true });
    expect(c).toMatchObject({ visitor_email: "jane@example.com", visitor_name: "Jane", status: "completed" });
    expect(sendChatDigestEmail).toHaveBeenCalledTimes(2);
    const [digest, options] = sendChatDigestEmail.mock.calls[1];
    expect(digest).toMatchObject({
      conversationId: c.id,
      visitorEmail: "jane@example.com",
      endedAt: c.ended_at,
      scoring,
      transcript: [{ role: "user", content: "I need a booking app" }],
    });
    expect(options.idempotencyKey).toBe(`chat-digest/${c.id}/late-email`);
    expect(scoreChatTranscript).toHaveBeenCalledTimes(1);

    await finish(c.id);
    await finish(c.id, "someone@example.com");
    expect(sendChatDigestEmail).toHaveBeenCalledTimes(2);
    expect(c.visitor_email).toBe("jane@example.com");
  });

  it("is recorded when the sweep ends the conversation during the request", async () => {
    const c = chat();
    db.before.set("rpc finalize_chat_conversation", () => {
      db.endConversation(c.id);
      Object.assign(db.digestOf(c.id)!, { status: "sent", attempts: 1, scoring_done: true, scoring });
    });
    expect(await (await finish(c.id)).json()).toEqual({ ok: true, alreadyEnded: true });
    expect(c.visitor_email).toBe("jane@example.com");
    expect(sendChatDigestEmail.mock.calls[0][0].visitorEmail).toBe("jane@example.com");
  });

  it("never replaces a captured email", async () => {
    const c = await swept({ visitor_email: "first@example.com" });
    expect(await (await finish(c.id)).json()).toEqual({ ok: true, alreadyEnded: true });
    expect(c.visitor_email).toBe("first@example.com");
    expect(sendChatDigestEmail).toHaveBeenCalledTimes(1);
  });

  it("is retried with the same content, even after the first digest ran out of attempts", async () => {
    sendChatDigestEmail.mockResolvedValue({ status: "failed", error: "timeout" });
    const c = await swept();
    for (let i = 1; i < MAX_DIGEST_ATTEMPTS; i += 1) {
      later(HOUR);
      await sweep();
    }
    expect(db.digestOf(c.id)?.status).toBe("exhausted");
    sendChatDigestEmail.mockClear();

    await finish(c.id);
    expect(db.digestOf(c.id)?.status).toBe("pending");
    later(HOUR);
    sendChatDigestEmail.mockResolvedValue({ status: "sent" });
    expect(await sweep()).toMatchObject({ sent: 1 });
    expect(sendChatDigestEmail.mock.calls[1]).toEqual(sendChatDigestEmail.mock.calls[0]);
  });

  it("takes over from a digest attempt still in flight", async () => {
    const c = chat();
    let release = () => {};
    sendChatDigestEmail.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ status: "sent" }))),
    );
    const first = finish(c.id, null);
    await vi.waitFor(() => expect(sendChatDigestEmail).toHaveBeenCalledTimes(1));
    await finish(c.id);
    release();
    await first;
    expect(sendChatDigestEmail.mock.calls.map(([digest, options]) => [digest.visitorEmail, options.idempotencyKey])).toEqual([
      [null, `chat-digest/${c.id}`],
      ["jane@example.com", `chat-digest/${c.id}/late-email`],
    ]);
    expect(db.digestOf(c.id)?.status).toBe("sent");
  });

  it("is ignored for empty, untracked and long-ended conversations, and when invalid", async () => {
    const empty = db.addConversation();
    await finish(empty.id, null);
    const untracked = db.addConversation({ status: "completed", ended_at: new Date().toISOString() }, false);
    db.addMessage(untracked.id, "old");
    const old = await swept();
    later(8 * 24 * HOUR);
    const recent = await swept();
    sendChatDigestEmail.mockClear();

    for (const c of [empty, untracked, old]) {
      expect(await (await finish(c.id)).json()).toEqual({ ok: true, alreadyEnded: true });
      expect(c.visitor_email).toBeNull();
    }
    await finish(recent.id, "not an email");
    expect(recent.visitor_email).toBeNull();
    expect((await finish(randomUUID())).status).toBe(404);
    expect(sendChatDigestEmail).not.toHaveBeenCalled();
  });

  it("answers 503 without logging the email when it cannot be saved", async () => {
    const c = await swept();
    db.failing.add("rpc add_late_chat_email");
    expect((await finish(c.id)).status).toBe(503);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("jane@example.com");
  });
});
