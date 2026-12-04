import { describe, expect, it } from "vitest";
import { relayRejectionNotices } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

// IGNORE and replies to settled held conversations (#180, spec #176,
// ADR-0003): every reply to a held-text alert has one predictable outcome,
// whatever state the conversation is in.
const janePhone = "+14785550101";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: ["jane@acme.com"],
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

let sid = 0;
function clientText(body: string, from = janePhone) {
  sid += 1;
  return { from, body, providerMessageId: `SMignoreclient${sid}`, mediaCount: 0 };
}
function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SMignorekyle${sid}` };
}

async function heldWorld() {
  const world = setup();
  const held = await world.desk.receiveClientText(clientText("got the announcement, thanks"));
  if (held.status !== "held") throw new Error("expected a held text");
  world.sms.sent.length = 0;
  return { ...world, conversation: held.conversation, label: `H${held.conversation.number}` };
}

describe("ticket desk: ignoring a held text by SMS", () => {
  it("marks the conversation ignored on IGNORE and texts the client nothing", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("IGNORE"));

    expect(result).toEqual({ status: "ignored", heldConversationId: world.conversation.id });
    expect(world.store.heldConversations[0].state).toBe("ignored");
    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "ignored", reason: null, heldConversationId: world.conversation.id }),
    ]);
  });

  it("ignores #H7 IGNORE by its number, even while a pending alert blocks plain replies", async () => {
    const world = await heldWorld();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    await world.store.startRelayAlert({
      ticketId: ticket.id,
      messageId: null,
      body: `[#${ticket.number} Acme] newer`,
      sentAt: "2026-12-02T15:59:00.000Z",
    });

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label.toLowerCase()} ignore`));

    expect(result).toEqual({ status: "ignored", heldConversationId: world.conversation.id });
    expect(world.store.heldConversations[0].state).toBe("ignored");
    expect(world.sms.sent).toEqual([]);
  });

  it("still refuses a plain IGNORE while an alert is unconfirmed", async () => {
    const world = await heldWorld();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    await world.store.startRelayAlert({
      ticketId: ticket.id,
      messageId: null,
      body: `[#${ticket.number} Acme] newer`,
      sentAt: "2026-12-02T15:59:00.000Z",
    });

    const result = await world.desk.receiveRelayReply(kyleText("IGNORE"));

    expect(result).toEqual({ status: "rejected", reason: "unconfirmed_alert" });
    expect(world.store.heldConversations[0].state).toBe("held");
  });

  it("rejects #H7 IGNORE with no alert about it in the last 7 days", async () => {
    const world = await heldWorld();
    world.clock.set("2026-12-09T15:00:01.000Z");

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label} IGNORE`));

    expect(result).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(world.store.heldConversations[0].state).toBe("held");
  });

  it("changes nothing for a retried MessageSid, even once a newer held alert is latest", async () => {
    const world = await heldWorld();
    const reply = kyleText("IGNORE");
    await world.desk.receiveRelayReply(reply);
    // A new text from the client starts a new held conversation and alert.
    const next = await world.desk.receiveClientText(clientText("one more thing"));
    if (next.status !== "held") throw new Error("expected a held text");
    world.sms.sent.length = 0;

    expect(await world.desk.receiveRelayReply(reply)).toEqual({ status: "duplicate" });

    expect(next.conversation.id).not.toBe(world.conversation.id);
    expect(world.store.heldConversations.map((held) => held.state)).toEqual(["ignored", "held"]);
    expect(world.store.relayReplies).toHaveLength(1);
    expect(world.sms.sent).toEqual([]);
  });

  it("leaves nothing behind when the ignore is interrupted, so the retry ignores", async () => {
    const world = await heldWorld();
    const reply = kyleText("IGNORE");
    world.store.interruptNextIntake = true;

    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.store.relayReplies).toEqual([]);

    expect(await world.desk.receiveRelayReply(reply)).toMatchObject({ status: "ignored" });
    expect(world.store.heldConversations[0].state).toBe("ignored");
  });
});

describe("ticket desk: replies to a settled held conversation", () => {
  it("posts a plain reply on an approved conversation's alert to its Ticket and texts it", async () => {
    const world = await heldWorld();
    const approved = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (approved.status !== "approved") throw new Error("expected an approval");
    await approved.followUp();
    // Kyle's latest alert is the held-text alert again.
    world.store.seedRelayAlert({
      heldConversationId: world.conversation.id,
      body: "[held] later",
      sentAt: "2026-12-02T15:30:00.000Z",
    });
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText("Swapping it tomorrow."));

    expect(result).toMatchObject({ status: "relayed", ticket: { id: approved.ticket.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Swapping it tomorrow." }]);
    expect(world.store.messagesFor(approved.ticket.id).map((message) => message.body)).toContain(
      "Swapping it tomorrow.",
    );
    expect(world.store.heldConversations[0].state).toBe("approved");
  });

  it("posts #H7 words on an approved conversation to its Ticket", async () => {
    const world = await heldWorld();
    const approved = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (approved.status !== "approved") throw new Error("expected an approval");
    await approved.followUp();
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label} Swapping it tomorrow.`));

    expect(result).toMatchObject({ status: "relayed", ticket: { id: approved.ticket.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Swapping it tomorrow." }]);
  });

  it("answers again on an answered conversation, and it stays answered", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("You're welcome!"));
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText("See you Saturday."));

    expect(result).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "See you Saturday." }]);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual([
      "You're welcome!",
      "See you Saturday.",
    ]);
    expect(world.store.tickets.size).toBe(0);
  });

  for (const reply of ["Actually, one thing", "#H{n} Actually, one thing"]) {
    it(`rejects "${reply}" on an ignored conversation and tells Kyle`, async () => {
      const world = await heldWorld();
      await world.desk.receiveRelayReply(kyleText("IGNORE"));
      const body = reply.replace("{n}", String(world.conversation.number));

      const result = await world.desk.receiveRelayReply(kyleText(body));

      expect(result).toEqual({ status: "rejected", reason: "held_ignored" });
      expect(world.sms.sent).toEqual([
        { to: testKylePhone, body: `Not sent: you dismissed ${world.label}, so nothing went to the client.` },
      ]);
      expect(world.store.heldConversations[0].state).toBe("ignored");
      expect(world.store.relayReplies[1]).toMatchObject({
        body,
        outcome: "rejected",
        reason: "held_ignored",
        heldConversationId: world.conversation.id,
      });
    });
  }

  it("rejects an answer when the admin ignores the conversation while it is being sent", async () => {
    const world = await heldWorld();
    const authorize = world.store.authorizeHeldAnswer.bind(world.store);
    world.store.authorizeHeldAnswer = async (input) => {
      await world.desk.ignoreHeldConversation({ heldConversationId: input.heldConversationId, settledBy: "admin-1" });
      return authorize(input);
    };

    const result = await world.desk.receiveRelayReply(kyleText("You're welcome!"));

    expect(result).toEqual({ status: "rejected", reason: "held_ignored" });
    expect(world.sms.sent).toEqual([
      { to: testKylePhone, body: `Not sent: you dismissed ${world.label}, so nothing went to the client.` },
    ]);
    expect(world.store.heldConversations[0].state).toBe("ignored");
  });

  it("leaves an approved conversation as it is on IGNORE and tells Kyle", async () => {
    const world = await heldWorld();
    const approved = await world.desk.receiveRelayReply(kyleText("#ok"));
    if (approved.status !== "approved") throw new Error("expected an approval");
    await approved.followUp();
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label} IGNORE`));

    expect(result).toEqual({ status: "rejected", reason: "held_settled" });
    expect(world.store.heldConversations[0].state).toBe("approved");
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not ignored: ${world.label} is already a ticket, so I left it open. Close it in the admin if you don't need it.`,
      },
    ]);
    expect(world.store.relayReplies.at(-1)).toMatchObject({
      outcome: "rejected",
      reason: "held_settled",
      heldConversationId: world.conversation.id,
    });
  });

  it("leaves an answered conversation as it is on IGNORE and tells Kyle", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("You're welcome!"));
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText("IGNORE"));

    expect(result).toEqual({ status: "rejected", reason: "held_settled" });
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.sms.sent).toEqual([
      { to: testKylePhone, body: `Not ignored: you already answered ${world.label}, so I left it as it was.` },
    ]);
  });

  it("rejects #new on a held-text alert in any state: there's nothing to split", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("IGNORE"));

    const result = await world.desk.receiveRelayReply(kyleText("#new split it"));

    expect(result).toEqual({ status: "rejected", reason: "nothing_to_split" });
    expect(world.store.tickets.size).toBe(0);
  });
});

describe("ticket desk: commands that don't fit their alert", () => {
  it("rejects #ok on an [unknown] alert", async () => {
    const world = setup();
    await world.desk.receiveClientText(clientText("who is this?", "+14785550177"));
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText("#ok"));

    expect(result).toEqual({ status: "rejected", reason: "not_held_alert" });
    expect(world.store.unmatchedTexts[0].outcome).toBe("pending");
    expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices.not_held_alert }]);
  });

  it("still dismisses an [unknown] alert's Unmatched text on IGNORE", async () => {
    const world = setup();
    await world.desk.receiveClientText(clientText("who is this?", "+14785550177"));
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText("IGNORE"));

    expect(result).toEqual({ status: "ignored", unmatchedTextId: world.store.unmatchedTexts[0].id });
    expect(world.store.unmatchedTexts[0].outcome).toBe("ignored");
    expect(world.sms.sent).toEqual([]);
  });
});

describe("ticket desk: ignoring a held text from the admin", () => {
  it("marks a held conversation ignored, records the admin, and texts no one", async () => {
    const world = await heldWorld();

    const result = await world.desk.ignoreHeldConversation({
      heldConversationId: world.conversation.id,
      settledBy: "admin-1",
    });

    expect(result).toEqual({ status: "ignored" });
    expect(world.store.heldConversations[0].state).toBe("ignored");
    expect(world.store.heldSettledBy(world.conversation.id)).toBe("admin-1");
    expect(world.store.relayReplies).toEqual([]);
    expect(world.sms.sent).toEqual([]);
  });

  it("then rejects Kyle's SMS reply about it", async () => {
    const world = await heldWorld();
    await world.desk.ignoreHeldConversation({ heldConversationId: world.conversation.id, settledBy: "admin-1" });

    const result = await world.desk.receiveRelayReply(kyleText("Thanks!"));

    expect(result).toEqual({ status: "rejected", reason: "held_ignored" });
  });

  it("is harmless on a conversation already ignored", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("IGNORE"));

    const result = await world.desk.ignoreHeldConversation({
      heldConversationId: world.conversation.id,
      settledBy: "admin-1",
    });

    expect(result).toEqual({ status: "ignored" });
    expect(world.store.heldConversations[0].state).toBe("ignored");
  });

  it("leaves an approved or answered conversation as it is", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("You're welcome!"));

    const result = await world.desk.ignoreHeldConversation({
      heldConversationId: world.conversation.id,
      settledBy: "admin-1",
    });

    expect(result).toEqual({ status: "already_settled", state: "answered" });
    expect(world.store.heldConversations[0].state).toBe("answered");
  });

  it("reports a conversation that doesn't exist", async () => {
    const world = setup();

    expect(
      await world.desk.ignoreHeldConversation({ heldConversationId: "missing", settledBy: "admin-1" }),
    ).toEqual({ status: "not_found" });
  });
});
