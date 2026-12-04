import { afterEach, describe, expect, it, vi } from "vitest";
import { relayRejectionNotices, TEXT_ACKNOWLEDGEMENT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone, triageResult } from "@/lib/ticketDesk/testing";

afterEach(() => {
  vi.restoreAllMocks();
});

// Approving a held conversation by SMS (`#ok`, `#ok H7`), spec #176 / #178,
// ADR-0003: the whole conversation becomes one Text Ticket.
const janePhone = "+14785550101";
const joePhone = "+14785550102";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: ["jane@acme.com"],
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Joe Doe", phoneE164: joePhone });
  return world;
}

let sid = 0;
function clientText(body: string, from = janePhone) {
  sid += 1;
  return { from, body, providerMessageId: `SMapprove${sid}`, mediaCount: 0 };
}
function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SMkyleok${sid}` };
}

/** A world with one held conversation of `texts`, its alerts on Kyle's phone. */
async function heldWorld(texts: Array<[string, string?]> = [["The contact form is broken"]]) {
  const world = setup();
  let conversation = null;
  for (const [index, [body, from]] of texts.entries()) {
    world.clock.set(`2026-12-02T15:0${index}:00.000Z`);
    const held = await world.desk.receiveClientText(clientText(body, from));
    if (held.status !== "held") throw new Error("expected a held text");
    conversation = held.conversation;
  }
  world.clock.set("2026-12-02T16:00:00.000Z");
  world.sms.sent.length = 0;
  return { ...world, conversation: conversation! };
}

describe("ticket desk: approving a held conversation with #ok", () => {
  it("opens one Text Ticket from every held text, oldest first, and acknowledges the client", async () => {
    const world = await heldWorld([
      ["The contact form is broken"],
      ["It shows an error on submit"],
      ["Joe here: same on my phone", joePhone],
    ]);

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));

    expect(result).toMatchObject({ status: "approved" });
    expect([...world.store.tickets.values()]).toEqual([
      expect.objectContaining({
        organizationId: "org-1",
        channel: "text",
        createdBy: null,
        status: "open",
        title: "The contact form is broken",
        description: "The contact form is broken",
      }),
    ]);
    const [ticket] = world.store.tickets.values();
    expect(
      world.store.messagesFor(ticket.id).map((message) => [message.body, message.visibility, message.authorId]),
    ).toEqual([
      ["It shows an error on submit", "public", null],
      ["Joe here: same on my phone", "public", null],
    ]);
    // Every inbound text is linked to the Ticket; the oldest opens it.
    expect(world.store.inboundTexts.map((entry) => [entry.ticketId, entry.opensTicket])).toEqual([
      [ticket.id, true],
      [ticket.id, false],
      [ticket.id, false],
    ]);
    expect(world.store.heldConversations).toEqual([
      expect.objectContaining({ id: world.conversation.id, state: "approved", ticketId: ticket.id }),
    ]);
    // The acknowledgement goes to the number that last texted, unchanged.
    expect(world.sms.sent.filter((message) => message.to !== testKylePhone)).toEqual([
      { to: joePhone, body: TEXT_ACKNOWLEDGEMENT },
    ]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({
        body: "#ok",
        outcome: "approved",
        reason: null,
        ticketId: ticket.id,
        heldConversationId: world.conversation.id,
      }),
    ]);
  });

  it("sends Kyle's words instead of the acknowledgement and posts them as his public reply", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("#OK yes, I'll fix it tomorrow"));

    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    const ticket = result.ticket;
    expect(world.store.messagesFor(ticket.id)).toEqual([
      expect.objectContaining({
        id: result.messageId,
        body: "yes, I'll fix it tomorrow",
        visibility: "public",
        authorId: "admin-1",
        channel: "text",
      }),
    ]);
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "yes, I'll fix it tomorrow" }]);
    expect(world.store.relayReplies[0]).toMatchObject({ outcome: "approved", messageId: result.messageId });
  });

  it("runs triage, then Kyle's numbered alert with flags, then the Notion task, only after the response", async () => {
    const world = await heldWorld([["The contact form is broken"], ["Leads are bouncing"]]);
    world.triage.next = { triage: triageResult({ suggested_priority: "urgent" }), hasScope: false };

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);

    // Before the follow-up: only the acknowledgement went out.
    expect(world.triage.requests).toEqual([]);
    expect(world.notion.tasks.size).toBe(0);
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toEqual([]);

    await result.followUp();

    const ticket = world.store.tickets.get(result.ticket.id)!;
    expect(ticket.aiTriagedAt).not.toBeNull();
    expect(ticket.priority).toBe("urgent");
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toEqual([
      { to: testKylePhone, body: `[#${ticket.number} Acme] The contact form is broken\n⚠ urgent` },
    ]);
    expect(world.store.relayAlerts.at(-1)).toMatchObject({ ticketId: ticket.id });
    expect(world.notion.taskFor(ticket.id)).toMatchObject({ title: "The contact form is broken" });
    expect(world.store.followUps.get(ticket.id)).toMatchObject({ kind: "approval", done: true });
  });

  it("never emails the acknowledgement when the client's number can't be texted", async () => {
    const world = await heldWorld();
    world.store.contactPhones[0].textingEnabled = false;

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));

    expect(result.status).toBe("approved");
    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
  });

  it("never emails the acknowledgement when its text fails", async () => {
    const world = await heldWorld();
    world.sms.failing = true;

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    world.sms.failing = false;
    await result.followUp();

    expect(world.mailer.sentOf("reply")).toEqual([]);
    expect(world.sms.sent.filter((message) => message.to !== testKylePhone)).toEqual([]);
  });

  it("emails Kyle's words when the client's number can't be texted", async () => {
    const world = await heldWorld();
    world.store.contactPhones[0].textingEnabled = false;

    const result = await world.desk.receiveRelayReply(kyleText("#ok on it today"));

    expect(result.status).toBe("approved");
    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], body: "on it today" }),
    ]);
  });

  it("triages the Ticket on every held text, without changing what the client sees", async () => {
    const world = await heldWorld([
      ["The contact form is broken"],
      ["It shows an error on submit"],
      ["Joe here: same on my phone", joePhone],
    ]);

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    await result.followUp();

    expect(world.triage.requests).toHaveLength(1);
    const triaged = world.triage.requests[0].ticket;
    expect(triaged.title).toBe("The contact form is broken");
    for (const text of ["The contact form is broken", "It shows an error on submit", "Joe here: same on my phone"]) {
      expect(triaged.description).toContain(text);
    }
    const ticket = world.store.tickets.get(result.ticket.id)!;
    expect(ticket.description).toBe("The contact form is broken");
    expect(
      world.store.messagesFor(ticket.id).filter((message) => message.visibility === "public").map((m) => m.body),
    ).toEqual(["It shows an error on submit", "Joe here: same on my phone"]);
  });

  it("gives triage the client's last text even when an earlier one is very long", async () => {
    const world = await heldWorld([["A".repeat(6000)], ["B".repeat(300)], ["Sunday works too"]]);

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    await result.followUp();

    // Triage reads at most 5,000 characters of a description.
    const description = world.triage.requests[0].ticket.description;
    expect(description.length).toBeLessThanOrEqual(5000);
    expect(description).toContain("B".repeat(300));
    expect(description).toContain("Sunday works too");
    expect(description.startsWith("AAAA")).toBe(true);
  });

  it("leaves triage owed, not run on the first text alone, when the held texts can't be read", async () => {
    const world = await heldWorld([["The contact form is broken"], ["It shows an error on submit"]]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const list = world.store.listHeldTextsForTicket.bind(world.store);
    world.store.listHeldTextsForTicket = async () => {
      throw new Error("database unavailable");
    };

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    await result.followUp();

    expect(world.store.tickets.get(result.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ done: false });

    world.store.listHeldTextsForTicket = list;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(world.store.tickets.get(result.ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(world.triage.requests.at(-1)?.ticket.description).toContain("It shows an error on submit");
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ done: true });
  });

  it("lets a later text from the client within 3 days join the new Ticket", async () => {
    const world = await heldWorld();
    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    world.clock.set("2026-12-04T10:00:00.000Z");

    const later = await world.desk.receiveClientText(clientText("Any update?"));

    expect(later).toMatchObject({ status: "joined", ticket: { id: result.ticket.id } });
    expect(world.store.heldConversations).toHaveLength(1);
  });
});

describe("ticket desk: the approval's acknowledgement", () => {
  const sentToJane = (world: { sms: { sent: Array<{ to: string; body: string }> } }) =>
    world.sms.sent.filter((message) => message.to === janePhone);

  it("is re-checked right before it is sent: texting turned off just then stops it", async () => {
    const world = await heldWorld();
    const confirm = world.store.confirmClientText.bind(world.store);
    world.store.confirmClientText = async (input) => {
      world.store.contactPhones[0].textingEnabled = false;
      return confirm(input);
    };

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    await result.followUp();

    expect(sentToJane(world)).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
    // Not sendable: settled, not retried.
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ replyDelivered: true, done: true });
  });

  it("is recorded as a text to the client", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));

    expect(result.status).toBe("approved");
    expect(world.store.outboundTexts).toEqual([
      expect.objectContaining({ to: janePhone, outcome: "sent", providerMessageId: expect.any(String) }),
    ]);
  });

  it("is retried by the daily sweep when Twilio refused it", async () => {
    const world = await heldWorld();
    world.sms.failing = true;
    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    world.sms.failing = false;
    await result.followUp();
    expect(sentToJane(world)).toEqual([]);
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ done: false });

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(sentToJane(world)).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ done: true });
    expect(world.mailer.sent).toEqual([]);
  });

  it("is never resent when its outcome is unknown", async () => {
    const world = await heldWorld();
    world.sms.timingOut = true;
    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    world.sms.timingOut = false;
    await result.followUp();

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(sentToJane(world)).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ replyDelivered: true });
  });

  it("never tells Kyle his reply may not have arrived when an acknowledgement was cut off", async () => {
    const world = await heldWorld();
    const send = world.sms.send;
    world.sms.send = async (message) => {
      // The request dies mid-send: it never returns.
      if (message.to === janePhone) return new Promise(() => {});
      return send(message);
    };
    const ok = kyleText("#ok");
    void world.desk.receiveRelayReply(ok);
    await new Promise((resolve) => setTimeout(resolve, 0));
    world.sms.send = send;
    const [ticket] = world.store.tickets.values();

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(world.sms.sent.filter((message) => message.to === testKylePhone).map((message) => message.body)).not.toContainEqual(
      expect.stringContaining("may not have reached"),
    );
    expect(sentToJane(world)).toEqual([]);
    expect(world.store.followUps.get(ticket.id)).toMatchObject({ replyDelivered: true, done: true });
  });
});

describe("ticket desk: which held conversation #ok approves", () => {
  it("rejects a plain #ok while any alert is unconfirmed, but #ok H<n> still approves", async () => {
    const world = await heldWorld();
    const other = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    await world.store.startRelayAlert({
      ticketId: other.id,
      messageId: null,
      body: `[#${other.number} Acme] maybe sent`,
      sentAt: "2026-12-02T15:30:00.000Z",
    });

    const plain = await world.desk.receiveRelayReply(kyleText("#ok"));
    expect(plain).toEqual({ status: "rejected", reason: "unconfirmed_alert" });
    expect(world.store.heldConversations[0].state).toBe("held");

    const named = await world.desk.receiveRelayReply(kyleText(`#ok H${world.conversation.number} on it`));
    expect(named).toMatchObject({ status: "approved", heldConversationId: world.conversation.id });
    expect(world.store.heldConversations[0].state).toBe("approved");
    expect(world.sms.sent.filter((message) => message.to === janePhone)).toEqual([{ to: janePhone, body: "on it" }]);
  });

  it("approves a named conversation that isn't the latest alert", async () => {
    const world = await heldWorld();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    world.store.seedRelayAlert({ ticketId: ticket.id, body: "newer", sentAt: "2026-12-02T15:50:00.000Z" });

    const result = await world.desk.receiveRelayReply(kyleText(`#ok h${world.conversation.number}`));

    expect(result).toMatchObject({ status: "approved", heldConversationId: world.conversation.id });
  });

  it("rejects #ok H<n> with no held-text alert about it in the last 7 days", async () => {
    const world = await heldWorld();
    world.clock.set("2026-12-09T15:01:00.000Z");

    const result = await world.desk.receiveRelayReply(kyleText(`#ok H${world.conversation.number}`));

    expect(result).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.store.relayReplies[0]).toMatchObject({ heldConversationId: world.conversation.id });
  });

  it("rejects #ok H<n> naming no held conversation", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("#ok H999"));

    expect(result).toEqual({ status: "rejected", reason: "unknown_held" });
    expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices.unknown_held }]);
  });

  it("rejects a plain #ok when the latest alert is about a Ticket", async () => {
    const world = await heldWorld();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    world.store.seedRelayAlert({ ticketId: ticket.id, body: "newer", sentAt: "2026-12-02T15:50:00.000Z" });

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));

    expect(result).toEqual({ status: "rejected", reason: "not_held_alert" });
    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.store.tickets.size).toBe(1);
    expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices.not_held_alert }]);
  });
});

describe("ticket desk: #ok on a conversation settled another way", () => {
  for (const [state, reason] of [
    ["ignored", "held_ignored"],
    ["answered", "held_answered"],
  ] as const) {
    it(`rejects #ok on an ${state} conversation and makes no Ticket`, async () => {
      const world = await heldWorld();
      world.store.heldConversations[0].state = state;

      const result = await world.desk.receiveRelayReply(kyleText("#ok"));

      expect(result).toEqual({ status: "rejected", reason });
      expect(world.store.tickets.size).toBe(0);
      expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices[reason] }]);
      expect(world.store.relayReplies[0]).toMatchObject({ heldConversationId: world.conversation.id });
    });
  }

  it("tells Kyle an ignored conversation was not approved", async () => {
    const world = await heldWorld();
    world.store.heldConversations[0].state = "ignored";

    await world.desk.receiveRelayReply(kyleText("#ok"));

    expect(world.sms.sent).toEqual([
      { to: testKylePhone, body: "Not approved: you dismissed that held text, so I didn't make a ticket." },
    ]);
  });
});

describe("ticket desk: approving once", () => {
  it("opens no second Ticket for a retried MessageSid or a second #ok", async () => {
    const world = await heldWorld();
    const ok = kyleText("#ok");

    const first = await world.desk.receiveRelayReply(ok);
    if (first.status !== "approved") throw new Error(`expected approved, got ${first.status}`);
    await first.followUp();
    const retried = await world.desk.receiveRelayReply(ok);
    const second = await world.desk.receiveRelayReply(kyleText(`#ok H${world.conversation.number} hello`));

    expect(retried).toEqual({ status: "duplicate" });
    expect(second).toMatchObject({ status: "approved", ticket: { id: first.ticket.id } });
    if (second.status === "approved") await second.followUp();
    expect(world.store.tickets.size).toBe(1);
    expect(world.store.messagesFor(first.ticket.id).filter((message) => !message.isSystem)).toEqual([]);
    expect(world.sms.sent.filter((message) => message.to === janePhone)).toEqual([
      { to: janePhone, body: TEXT_ACKNOWLEDGEMENT },
    ]);
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
  });

  it("is finished by Twilio's retry when the approval's response was lost", async () => {
    const world = await heldWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = kyleText("#ok");

    world.store.loseNextCommitResponse = true;
    await expect(world.desk.receiveRelayReply(ok)).rejects.toThrow();
    const [ticket] = world.store.tickets.values();
    expect(world.sms.sent).toEqual([]);

    const retry = await world.desk.receiveRelayReply(ok);
    expect(retry.status).toBe("duplicate");
    expect(world.sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();

    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toHaveLength(1);
    expect(world.notion.taskFor(ticket.id)).not.toBeNull();
    expect(world.store.followUps.get(ticket.id)).toMatchObject({ done: true });
  });

  it("is finished by the daily sweep without resending settled steps", async () => {
    const world = await heldWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.notion.failing = true;

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    await result.followUp();
    expect(world.notion.tasks.size).toBe(0);
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ done: false });

    world.notion.failing = false;
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });

    expect(world.notion.taskFor(result.ticket.id)).not.toBeNull();
    expect(world.triage.requests).toHaveLength(1);
    expect(world.sms.sent.filter((message) => message.to === janePhone)).toHaveLength(1);
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toHaveLength(1);
    expect(world.store.followUps.get(result.ticket.id)).toMatchObject({ done: true });
  });

  it("leaves nothing behind when the approval is interrupted, so the retry approves", async () => {
    const world = await heldWorld();
    const ok = kyleText("#ok");

    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveRelayReply(ok)).rejects.toThrow();
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.heldConversations[0].state).toBe("held");

    expect(await world.desk.receiveRelayReply(ok)).toMatchObject({ status: "approved" });
    expect(world.store.tickets.size).toBe(1);
  });
});
