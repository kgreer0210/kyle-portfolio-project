import { describe, expect, it } from "vitest";
import { conversationReplyNotSentReasons } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone, testSiteUrl } from "@/lib/ticketDesk/testing";

/** Texts that went to clients (Kyle's own alerts left out). */
function clientTexts(sent: Array<{ to: string; body: string }>) {
  return sent.filter((message) => message.to !== testKylePhone);
}

const janePhone = "+14785550101";
const bobPhone = "+14785550102";
const kyle = { id: "admin-1", email: "kyle@kygrsolutions.com" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan" });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Bob Roe", phoneE164: bobPhone });
  return world;
}

let sid = 0;
function text(body: string, from = janePhone) {
  sid += 1;
  return { from, to: "+14787775799", body, providerMessageId: `SMreply${sid}`, mediaCount: 0 };
}

let request = 0;
function reply(body: string, overrides: { requestId?: string; organizationId?: string } = {}) {
  request += 1;
  return {
    organizationId: overrides.organizationId ?? "org-1",
    author: kyle,
    body,
    requestId: overrides.requestId ?? `00000000-0000-4000-8000-${String(request).padStart(12, "0")}`,
  };
}

describe("ticket desk: Kyle replies in a client's conversation", () => {
  it("texts the number that last texted and marks the pending group answered", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("is the site down?", janePhone));
    await desk.receiveClientText(text("nvm, it's back", bobPhone));

    const result = await desk.replyInConversation(reply("Glad it's back. I'll keep an eye on it."));

    expect(result).toMatchObject({ status: "sent", to: bobPhone });
    expect(clientTexts(sms.sent)).toEqual([
      { to: bobPhone, body: "Glad it's back. I'll keep an eye on it.", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` },
    ]);
    const conversation = store.conversationFor("org-1");
    expect(conversation.map((message) => message.pendingState)).toEqual(["answered", "answered", null]);
    expect(conversation[2]).toMatchObject({
      direction: "out",
      body: "Glad it's back. I'll keep an eye on it.",
      toNumber: bobPhone,
      providerMessageId: expect.stringMatching(/^SM/),
      deliveryStatus: "queued",
      authorId: kyle.id,
      ticketId: null,
    });
    expect(store.tickets.size).toBe(0);
  });

  it("doesn't text an opted-out number, has no email fallback, and leaves the texts pending", async () => {
    const { desk, store, sms, mailer, clock } = setup();
    await desk.receiveClientText(text("thanks!"));
    await store.recordTextKeywordConsent({
      phoneE164: janePhone,
      consent: false,
      keyword: "STOP",
      occurredAt: clock.now().toISOString(),
    });

    const result = await desk.replyInConversation(reply("You're welcome"));

    expect(result).toEqual({ status: "not_sent", reason: "opted_out" });
    expect(conversationReplyNotSentReasons.opted_out).toMatch(/^Not sent: .*STOP/);
    expect(clientTexts(sms.sent)).toEqual([]);
    expect(mailer.sent).toEqual([]);
    expect(store.conversationFor("org-1")).toEqual([
      expect.objectContaining({ direction: "in", pendingState: "pending" }),
    ]);
  });

  it("doesn't text a number with texting turned off", async () => {
    const { desk, store, sms, mailer } = setup();
    await desk.receiveClientText(text("thanks!"));
    store.contactPhones.find((entry) => entry.phoneE164 === janePhone)!.textingEnabled = false;

    const result = await desk.replyInConversation(reply("You're welcome"));

    expect(result).toEqual({ status: "not_sent", reason: "texting_off" });
    expect(clientTexts(sms.sent)).toEqual([]);
    expect(mailer.sent).toEqual([]);
    expect(store.conversationFor("org-1").map((message) => message.pendingState)).toEqual(["pending"]);
  });

  it("doesn't text a number that was moved to another client since it texted", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("thanks!"));
    store.removeContactPhone(janePhone);
    store.addOrganization({ id: "org-2", name: "Globex", billingType: null });
    store.addContactPhone({ organizationId: "org-2", contactName: "Jane Doe", phoneE164: janePhone });

    const result = await desk.replyInConversation(reply("You're welcome"));

    expect(result).toEqual({ status: "not_sent", reason: "no_number" });
    expect(clientTexts(sms.sent)).toEqual([]);
  });

  it("has nobody to text when the client never texted", async () => {
    const { desk, sms } = setup();

    expect(await desk.replyInConversation(reply("Hi"))).toEqual({ status: "not_sent", reason: "no_number" });
    expect(clientTexts(sms.sent)).toEqual([]);
  });

  it("reports a refused send as Not sent and keeps nothing, so I can try again", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("thanks!"));
    sms.failing = true;
    const attempt = reply("You're welcome");

    expect(await desk.replyInConversation(attempt)).toEqual({ status: "not_sent", reason: "failed" });
    expect(store.conversationFor("org-1").map((message) => message.direction)).toEqual(["in"]);
    expect(store.conversationFor("org-1")[0].pendingState).toBe("pending");

    sms.failing = false;
    expect(await desk.replyInConversation(attempt)).toMatchObject({ status: "sent", to: janePhone });
    expect(clientTexts(sms.sent)).toHaveLength(1);
  });

  it("reports Not sent, and leaves the texts pending, when the opt-out check fails before the send", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("thanks!"));
    store.failOptOutLookup = true;
    const attempt = reply("You're welcome");

    expect(await desk.replyInConversation(attempt)).toEqual({ status: "not_sent", reason: "failed" });
    expect(clientTexts(sms.sent)).toHaveLength(0);
    expect(store.conversationFor("org-1").map((message) => message.pendingState)).toEqual(["pending"]);

    store.failOptOutLookup = false;
    expect(await desk.replyInConversation(attempt)).toMatchObject({ status: "sent", to: janePhone });
  });

  it("reports a gateway that isn't live as Not sent", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("thanks!"));
    sms.disabled = true;

    expect(await desk.replyInConversation(reply("You're welcome"))).toEqual({
      status: "not_sent",
      reason: "gateway_off",
    });
    expect(store.conversationFor("org-1").map((message) => message.direction)).toEqual(["in"]);
  });

  it("keeps a timed-out send as sent, since it may have gone out", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("thanks!"));
    sms.timingOut = true;

    const result = await desk.replyInConversation(reply("You're welcome"));

    expect(result).toMatchObject({ status: "sent", uncertain: true });
    expect(store.conversationFor("org-1").map((message) => message.pendingState)).toEqual(["answered", null]);
  });

  it("sends a double-submitted reply once", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("is the site down?"));
    const attempt = reply("Looking now");

    const [first, second] = await Promise.all([
      desk.replyInConversation(attempt),
      desk.replyInConversation(attempt),
    ]);
    const third = await desk.replyInConversation(attempt);

    // The second arrives while the first is sending; the third after it went out.
    expect([first.status, second.status].sort()).toEqual(["in_flight", "sent"]);
    expect(third).toMatchObject({ status: "duplicate" });
    expect(clientTexts(sms.sent)).toEqual([{ to: janePhone, body: "Looking now", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` }]);
    expect(store.conversationFor("org-1").filter((message) => message.direction === "out")).toHaveLength(1);
  });

  it("doesn't answer a text assigned to the client while the reply was sending", async () => {
    const { desk, store, sms, clock } = setup();
    const strangerPhone = "+14785550999";
    clock.set("2026-12-02T10:00:00.000Z");
    const unknown = await desk.receiveClientText(text("this is Sam, new number", strangerPhone));
    if (unknown.status !== "unmatched") throw new Error(unknown.status);
    clock.set("2026-12-02T11:00:00.000Z");
    await desk.receiveClientText(text("is the site down?"));
    clock.set("2026-12-02T11:10:00.000Z");
    sms.onSend = async () => {
      sms.onSend = null;
      await desk.assignUnmatchedText({
        unmatchedTextId: unknown.unmatchedText.id,
        organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
        contactName: "Sam",
      });
    };

    expect(await desk.replyInConversation(reply("Looking now"))).toMatchObject({ status: "sent", to: janePhone });

    const inbound = store.conversationFor("org-1").filter((message) => message.direction === "in");
    expect(inbound.map((message) => [message.body, message.pendingState])).toEqual([
      ["this is Sam, new number", "pending"],
      ["is the site down?", "answered"],
    ]);
  });

  it("only answers texts received up to the reply", async () => {
    const { desk, store, clock } = setup();
    await desk.receiveClientText(text("is the site down?"));
    await desk.replyInConversation(reply("Looking now"));
    clock.set("2026-12-02T15:05:00.000Z");
    await desk.receiveClientText(text("also the logo"));

    expect(store.conversationFor("org-1").map((message) => message.pendingState)).toEqual([
      "answered",
      null,
      "pending",
    ]);
  });
});

describe("ticket desk: No reply needed", () => {
  it("archives the pending group silently", async () => {
    const { desk, store, sms, mailer } = setup();
    await desk.receiveClientText(text("got it"));
    await desk.receiveClientText(text("thanks!"));
    const sentBefore = sms.sent.length;
    const [first] = store.conversationFor("org-1");

    const result = await desk.dismissPendingTexts({
      organizationId: "org-1",
      pendingGroupId: first.pendingGroupId!,
    });

    expect(result).toEqual({ status: "archived" });
    expect(store.conversationFor("org-1").map((message) => message.pendingState)).toEqual([
      "archived",
      "archived",
    ]);
    expect(sms.sent).toHaveLength(sentBefore);
    expect(mailer.sent).toEqual([]);
    expect(store.tickets.size).toBe(0);
  });

  it("is safe to double-submit", async () => {
    const { desk, store } = setup();
    await desk.receiveClientText(text("got it"));
    const group = { organizationId: "org-1", pendingGroupId: store.conversationFor("org-1")[0].pendingGroupId! };

    const results = await Promise.all([desk.dismissPendingTexts(group), desk.dismissPendingTexts(group)]);

    expect(results.map((result) => result.status).sort()).toEqual(["already_handled", "archived"]);
    expect(store.conversationFor("org-1")[0].pendingState).toBe("archived");
  });

  it("leaves an answered group as answered, and never touches another client's group", async () => {
    const { desk, store } = setup();
    await desk.receiveClientText(text("got it"));
    const groupId = store.conversationFor("org-1")[0].pendingGroupId!;
    await desk.replyInConversation(reply("👍"));

    expect(await desk.dismissPendingTexts({ organizationId: "org-1", pendingGroupId: groupId })).toEqual({
      status: "already_handled",
    });
    expect(await desk.dismissPendingTexts({ organizationId: "org-2", pendingGroupId: groupId })).toEqual({
      status: "not_found",
    });
    expect(store.conversationFor("org-1")[0].pendingState).toBe("answered");
  });
});
