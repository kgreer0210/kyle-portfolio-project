import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeChatDb } from "@/lib/chatDigestTesting";

const holder = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof createFakeChatDb> }));
const sendChatDigestEmail = vi.hoisted(() => vi.fn());
const scoreChatTranscript = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => holder.db.client }));
vi.mock("@/lib/notifications", () => ({ sendChatDigestEmail }));
vi.mock("@/lib/chatLeadScoring", () => ({ scoreChatTranscript }));

import {
  finalizeChatConversation,
  MAX_DIGEST_ATTEMPTS,
  SCORING_TIMEOUT_MS,
  sweepChatDigests,
} from "@/lib/chatDigestDelivery";

const HOUR = 60 * 60 * 1000;
const scoring = { summary: "Needs an app.", overall_score: 80, score_tier: "high" };
let db: ReturnType<typeof createFakeChatDb>;

const sweep = (limit?: number) => sweepChatDigests({ deadline: Date.now() + 60_000, limit });
const finalize = (conversationId: string) =>
  finalizeChatConversation({ conversationId, status: "completed", visitorName: null, visitorEmail: null });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

function chat(tracked = true) {
  const c = db.addConversation({ visitor_email: "jane@example.com" }, tracked);
  db.addMessage(c.id, "I need an app");
  return c;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
  db = holder.db = createFakeChatDb();
  sendChatDigestEmail.mockReset().mockResolvedValue({ status: "sent" });
  scoreChatTranscript.mockReset().mockResolvedValue(scoring);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sweepChatDigests", () => {
  it("ends idle conversations only, and never ones from before tracking", async () => {
    const old = chat(false);
    const idle = chat();
    later(2 * HOUR);
    const recent = chat();

    expect(await sweep()).toMatchObject({ attempted: 1, sent: 1 });
    expect(idle.status).toBe("completed");
    expect(recent.status).toBe("active");
    expect(old.status).toBe("active");
    expect(await sweep()).toMatchObject({ attempted: 0 });
  });

  it("retries a failed digest with the same content and key", async () => {
    const c = chat();
    sendChatDigestEmail.mockResolvedValueOnce({ status: "failed", error: "timeout" });
    expect(await finalize(c.id)).toMatchObject({ digest: "pending" });
    expect(await sweep()).toMatchObject({ attempted: 0 });

    later(24 * HOUR);
    scoreChatTranscript.mockResolvedValue({ ...scoring, summary: "Different." });
    expect(await sweep()).toMatchObject({ attempted: 1, sent: 1 });
    expect(scoreChatTranscript).toHaveBeenCalledTimes(1);
    expect(sendChatDigestEmail.mock.calls[1]).toEqual(sendChatDigestEmail.mock.calls[0]);
  });

  it("gives up after the last attempt", async () => {
    const c = chat();
    sendChatDigestEmail.mockResolvedValue({ status: "failed", error: "timeout" });
    await finalize(c.id);
    for (let i = 0; i < MAX_DIGEST_ATTEMPTS + 1; i += 1) {
      later(24 * HOUR);
      await sweep();
    }
    expect(sendChatDigestEmail).toHaveBeenCalledTimes(MAX_DIGEST_ATTEMPTS);
    expect(db.digestOf(c.id)?.status).toBe("exhausted");
  });

  it("recovers an attempt that died after the claim", async () => {
    const c = chat();
    db.failing.add("rpc finish_chat_digest");
    expect(await finalize(c.id)).toMatchObject({ outcome: "claimed", digest: "pending" });
    db.failing.clear();
    later(HOUR);
    expect(await sweep()).toMatchObject({ sent: 1 });
    expect(sendChatDigestEmail.mock.calls[1]).toEqual(sendChatDigestEmail.mock.calls[0]);
  });

  it("retries when the transcript cannot be read after the claim", async () => {
    const c = chat();
    db.failing.add("GET chat_messages");
    expect(await finalize(c.id)).toMatchObject({ digest: "pending", scored: false });
    expect(sendChatDigestEmail).not.toHaveBeenCalled();
    db.failing.clear();
    later(HOUR);
    expect(await sweep()).toMatchObject({ sent: 1 });
  });

  it("closes an unconfigured first attempt but not a retry", async () => {
    const c = chat();
    sendChatDigestEmail.mockResolvedValueOnce({ status: "failed", error: "timeout" });
    await finalize(c.id);
    sendChatDigestEmail.mockResolvedValue({ status: "not_configured" });
    expect(await finalize(chat().id)).toMatchObject({ digest: "not_configured" });
    later(HOUR);
    expect(await sweep()).toMatchObject({ retrying: 1 });
  });

  it("sends an unscored digest when scoring hangs", async () => {
    const c = chat();
    scoreChatTranscript.mockReturnValue(new Promise(() => {}));
    const pending = finalize(c.id);
    await vi.advanceTimersByTimeAsync(SCORING_TIMEOUT_MS + 10);
    expect(await pending).toMatchObject({ scored: false, digest: "sent" });
    expect(db.digestOf(c.id)).toMatchObject({ scoring_done: true, scoring: null });
  });

  it("stops at the batch size and the deadline", async () => {
    chat();
    chat();
    chat();
    later(2 * HOUR);
    expect(await sweep(2)).toMatchObject({ attempted: 2 });
    expect(await sweepChatDigests({ deadline: Date.now() })).toMatchObject({ attempted: 0 });
  });

  it("throws when nothing can be claimed, so the cron reports it", async () => {
    db.failing.add("rpc claim_chat_digest");
    await expect(sweep()).rejects.toThrow("claim_chat_digest failed");
  });
});
