import { describe, expect, it } from "vitest";
import { relayRejectionNotices } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

// Answering a held text by SMS (#179, spec #176, ADR-0003): a plain reply to
// a held-text alert, or `#H7 …`, texts the client Kyle's words. No Ticket.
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
  return { from, body, providerMessageId: `SManswerclient${sid}`, mediaCount: 0 };
}
function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SManswerkyle${sid}` };
}

async function heldWorld() {
  const world = setup();
  const held = await world.desk.receiveClientText(clientText("are you open Saturday?"));
  if (held.status !== "held") throw new Error("expected a held text");
  world.sms.sent.length = 0;
  return { ...world, conversation: held.conversation, label: `H${held.conversation.number}` };
}

describe("ticket desk: answering a held text by SMS", () => {
  it("texts the client Kyle's plain reply, opens no Ticket, and marks the conversation answered", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    expect(result).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual([
      "Yes, 9 to 1.",
    ]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "answered", reason: null, heldConversationId: world.conversation.id }),
    ]);
    expect(world.mailer.sent).toEqual([]);
  });

  it("answers #H7 by its number, even while a pending alert blocks plain replies", async () => {
    const world = await heldWorld();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    // An alert whose send was never confirmed: plain replies are refused.
    await world.store.startRelayAlert({
      ticketId: ticket.id,
      messageId: null,
      body: `[#${ticket.number} Acme] newer`,
      sentAt: "2026-12-02T14:59:00.000Z",
    });

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label} Yes, 9 to 1.`));

    expect(result).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.tickets.size).toBe(1);
  });

  it("answers #H7 when it isn't Kyle's latest alert", async () => {
    const world = await heldWorld();
    const other = await world.desk.receiveClientText(clientText("hi", "+14785550177"));
    expect(other.status).toBe("unmatched");
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label.toLowerCase()}: Yes, 9 to 1.`));

    expect(result).toMatchObject({ status: "answered" });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
  });

  it("texts the number that last texted in the conversation", async () => {
    const world = await heldWorld();
    const joePhone = "+14785550102";
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Joe Doe", phoneE164: joePhone });
    await world.desk.receiveClientText(clientText("Joe here: and Sunday?", joePhone));
    world.sms.sent.length = 0;

    await world.desk.receiveRelayReply(kyleText("Closed Sundays."));

    expect(world.sms.sent).toEqual([{ to: joePhone, body: "Closed Sundays." }]);
  });

  it("rejects #H7 with no alert about it in the last 7 days", async () => {
    const world = await heldWorld();
    world.clock.set("2026-12-09T15:00:01.000Z");

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label} Yes`));

    expect(result).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices.no_recent_alert }]);
    expect(world.store.heldConversations[0].state).toBe("held");
  });

  it("rejects #H7 naming no held conversation", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("#H999 Yes"));

    expect(result).toEqual({ status: "rejected", reason: "unknown_held" });
    expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices.unknown_held }]);
  });

  it("rejects an empty #H7 and sends the client nothing", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText(`#${world.label}`));

    expect(result).toEqual({ status: "rejected", reason: "empty" });
    expect(world.sms.sent.map((message) => message.to)).toEqual([testKylePhone]);
    expect(world.store.heldConversations[0].state).toBe("held");
  });

  it("sends no second answer for a retried MessageSid", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");

    await world.desk.receiveRelayReply(reply);
    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toEqual({ status: "duplicate" });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
    expect(world.store.relayReplies).toHaveLength(1);
  });

  it("records the answer on a retry after the first attempt died once it was sent, without sending it again", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    world.store.interruptNextIntake = true; // the answer's write fails after the send

    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.heldConversations[0].state).toBe("held");
    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toMatchObject({ status: "answered", uncertain: false });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });
});

describe("ticket desk: a held-text answer that can't be texted", () => {
  const cases: Array<[string, (world: Awaited<ReturnType<typeof heldWorld>>) => void | Promise<void>, string]> = [
    [
      "the client opted out",
      (world) =>
        world.store.recordTextKeywordConsent({
          phoneE164: janePhone,
          occurredAt: "2026-12-02T14:00:00.000Z",
          consent: false,
          keyword: "STOP",
        }),
      "because they texted STOP",
    ],
    [
      "texting is off for the number",
      (world) => {
        world.store.contactPhones[0].textingEnabled = false;
      },
      "because texting is off for their number",
    ],
    [
      "the number was removed",
      (world) => world.store.removeContactPhone(janePhone),
      "because their number was removed or moved to another client",
    ],
    [
      "the number moved to another client",
      (world) => {
        world.store.addOrganization({ id: "org-2", name: "Globex", billingType: null, memberEmails: [] });
        world.store.contactPhones[0].organizationId = "org-2";
      },
      "because their number was removed or moved to another client",
    ],
    [
      "Twilio refused the text",
      (world) => {
        const send = world.sms.send;
        world.sms.send = async (message) => {
          if (message.to === janePhone) {
            world.sms.failing = true;
            try {
              return await send(message);
            } finally {
              world.sms.failing = false;
            }
          }
          return send(message);
        };
      },
      "because the text didn't go through",
    ],
  ];

  for (const [name, arrange, because] of cases) {
    it(`sends nothing, keeps it held, logs the rejection and tells Kyle when ${name}`, async () => {
      const world = await heldWorld();
      await arrange(world);

      const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

      expect(result).toEqual({ status: "rejected", reason: "held_not_sendable" });
      expect(world.store.heldConversations[0].state).toBe("held");
      expect(world.store.heldAnswersFor(world.conversation.id)).toEqual([]);
      expect(world.store.relayReplies).toEqual([
        expect.objectContaining({
          outcome: "rejected",
          reason: "held_not_sendable",
          heldConversationId: world.conversation.id,
        }),
      ]);
      expect(world.sms.sent).toEqual([
        {
          to: testKylePhone,
          body: `Not sent: I couldn't text your answer to Acme ${because}. ${world.label} is still waiting. Reply #ok ${world.label} to make it a ticket.`,
        },
      ]);
      expect(world.mailer.sent).toEqual([]);
    });
  }
});

describe("ticket desk: a held-text answer whose send is uncertain", () => {
  it("settles it as answered, warns Kyle, and never resends it", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const send = world.sms.send;
    world.sms.send = async (message) => {
      world.sms.timingOut = message.to === janePhone;
      try {
        return await send(message);
      } finally {
        world.sms.timingOut = false;
      }
    };

    const result = await world.desk.receiveRelayReply(reply);
    const retried = await world.desk.receiveRelayReply(reply);

    expect(result).toMatchObject({ status: "answered", uncertain: true });
    expect(retried).toEqual({ status: "duplicate" });
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
    expect(world.sms.sent).toEqual([
      { to: janePhone, body: "Yes, 9 to 1." },
      {
        to: testKylePhone,
        body: `Check ${world.label}: your answer to Acme may not have arrived. I won't send it again, so text them yourself if they don't reply.`,
      },
    ]);
  });

  it("treats a send cut off mid-way as uncertain on the retry", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const send = world.sms.send;
    world.sms.send = async (message) => {
      if (message.to === janePhone) throw new Error("request died mid-send");
      return send(message);
    };
    // A bare Error has no status: the outcome is unknown, like a dropped request.
    const first = await world.desk.receiveRelayReply(reply);

    expect(first).toMatchObject({ status: "answered", uncertain: true });
    expect(world.store.outboundTexts).toEqual([expect.objectContaining({ kind: "answer", outcome: "sending" })]);
  });
});

describe("ticket desk: copy Kyle reads about held-text answers", () => {
  it("never says real-time", () => {
    const copy = [
      relayRejectionNotices.held_not_sendable,
      relayRejectionNotices.unknown_held,
    ];
    for (const text of copy) expect(text.toLowerCase()).not.toContain("real-time");
  });
});
