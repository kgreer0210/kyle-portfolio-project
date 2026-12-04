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

describe("ticket desk: a retried held answer resumes its own conversation", () => {
  /** Kyle's answer goes out, then the request dies before it is recorded. */
  async function answerThenDie(world: Awaited<ReturnType<typeof heldWorld>>, body = "Yes, 9 to 1.") {
    const reply = kyleText(body);
    world.store.interruptNextIntake = true; // the answer's write fails after the send
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.sms.sent).toEqual([{ to: janePhone, body }]);
    world.sms.sent.length = 0;
    return reply;
  }

  function addGlobex(world: Awaited<ReturnType<typeof heldWorld>>) {
    world.store.addOrganization({ id: "org-2", name: "Globex", billingType: null, memberEmails: ["hank@globex.com"] });
    world.store.addContactPhone({ organizationId: "org-2", contactName: "Hank", phoneE164: "+14785550301" });
  }

  it("records the answer on H7 when a newer Ticket alert arrived before the retry", async () => {
    const world = await heldWorld();
    const reply = await answerThenDie(world);
    addGlobex(world);
    const other = world.store.seedTextTicket({ organizationId: "org-2", fromNumber: "+14785550301", body: "help" });
    world.store.seedRelayAlert({ ticketId: other.id, body: `[#${other.number} Globex] help`, sentAt: "2026-12-02T15:00:30.000Z" });

    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
    expect(world.store.messagesFor(other.id)).toEqual([]);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual(["Yes, 9 to 1."]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "answered", heldConversationId: world.conversation.id }),
    ]);
  });

  it("records the answer on H7, not on a newer held conversation whose alert arrived before the retry", async () => {
    const world = await heldWorld();
    const reply = await answerThenDie(world);
    addGlobex(world);
    world.clock.set("2026-12-02T15:00:30.000Z");
    const newer = await world.desk.receiveClientText(clientText("are you hiring?", "+14785550301"));
    if (newer.status !== "held") throw new Error("expected a held text");
    world.sms.sent.length = 0;

    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([]);
    expect(world.store.heldConversations.map((entry) => entry.state)).toEqual(["answered", "held"]);
    expect(world.store.heldAnswersFor(newer.conversation.id)).toEqual([]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });

  it("records the answer without re-sending it when H7 was approved before the retry", async () => {
    const world = await heldWorld();
    const reply = await answerThenDie(world);
    const approved = await world.desk.approveHeldText({
      heldConversationId: world.conversation.id,
      admin: { id: "admin-1", email: "kyle@kygrsolutions.com" },
    });
    if (approved.status !== "approved") throw new Error("expected an approval");
    world.sms.sent.length = 0;

    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toMatchObject({ status: "answered", conversation: { id: world.conversation.id, state: "approved" } });
    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
    // It went out before the approval, so it belongs in the Ticket's history.
    expect(world.store.messagesFor(approved.ticket.id).map((message) => message.body)).toEqual(["Yes, 9 to 1."]);
    expect(world.store.heldConversations[0].state).toBe("approved");
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });
});

describe("ticket desk: a duplicate delivery of a held answer while it is being sent", () => {
  it("settles nothing and throws so Twilio retries later, while the first attempt is sending", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const send = world.sms.send;
    let duplicate: Promise<unknown> | null = null;
    world.sms.send = async (message) => {
      if (message.to === janePhone && !duplicate) {
        duplicate = world.desk.receiveRelayReply(reply);
        await expect(duplicate).rejects.toThrow();
      }
      return send(message);
    };

    const result = await world.desk.receiveRelayReply(reply);

    expect(duplicate).not.toBeNull();
    expect(result).toMatchObject({ status: "answered", uncertain: false });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });

  it("settles nothing and throws while the first attempt is between its authorization and re-check", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const confirm = world.store.confirmClientText.bind(world.store);
    let duplicated = false;
    world.store.confirmClientText = async (input) => {
      if (!duplicated) {
        duplicated = true;
        await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
      }
      return confirm(input);
    };

    const result = await world.desk.receiveRelayReply(reply);

    expect(duplicated).toBe(true);
    expect(result).toMatchObject({ status: "answered", uncertain: false });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
  });

  it("lets Twilio's immediate retry send an answer whose first attempt failed before its re-check", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const confirm = world.store.confirmClientText.bind(world.store);
    let failed = false;
    world.store.confirmClientText = async (input) => {
      if (!failed) {
        failed = true;
        throw new Error("database unavailable");
      }
      return confirm(input);
    };
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.sms.sent).toEqual([]);

    // Within seconds, as Twilio retries: the failed attempt left nothing in the way.
    const result = await world.desk.receiveRelayReply(reply);

    expect(result).toMatchObject({ status: "answered", uncertain: false });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });

  it("counts a send cut off mid-way as uncertain only once it is stale", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const send = world.sms.send;
    world.sms.send = async (message) => {
      // The first attempt's request dies here: the send never returns.
      if (message.to === janePhone) return new Promise(() => {});
      return send(message);
    };
    void world.desk.receiveRelayReply(reply);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(world.store.outboundTexts).toEqual([expect.objectContaining({ outcome: "sending" })]);

    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.sms.sent).toEqual([]);
    expect(world.store.relayReplies).toEqual([]);

    world.clock.set("2026-12-02T15:01:01.000Z");
    const result = await world.desk.receiveRelayReply(reply);

    expect(result).toMatchObject({ status: "answered", uncertain: true });
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Check ${world.label}: your answer to Acme may not have arrived. I won't send it again, so text them yourself if they don't reply.`,
      },
    ]);
  });
});

describe("ticket desk: an overlapping delivery of a held answer routed elsewhere", () => {
  const hankPhone = "+14785550301";

  /**
   * Delivery B of Kyle's reply checks for an earlier answer send before
   * delivery A authorizes one, then routes only once A is sending and
   * `meanwhile` changed what B's routing sees.
   */
  async function overlap(world: Awaited<ReturnType<typeof heldWorld>>, meanwhile: () => Promise<unknown>) {
    world.store.addOrganization({ id: "org-2", name: "Globex", billingType: null, memberEmails: ["hank@globex.com"] });
    world.store.addContactPhone({ organizationId: "org-2", contactName: "Hank", phoneE164: hankPhone });
    const reply = kyleText("Yes, 9 to 1.");
    const find = world.store.findHeldAnswerSend.bind(world.store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    world.store.findHeldAnswerSend = async (providerMessageId) => {
      calls += 1;
      const call = calls;
      const found = await find(providerMessageId);
      if (call === 1) await gate; // B, paused after finding nothing
      return found;
    };
    const b = world.desk.receiveRelayReply(reply).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    const send = world.sms.send;
    let bOutcome: Awaited<typeof b> | null = null;
    world.sms.send = async (message) => {
      if (message.to === janePhone && !bOutcome) {
        await meanwhile();
        release();
        bOutcome = await b;
      }
      return send(message);
    };
    const a = await world.desk.receiveRelayReply(reply);
    return { a, b: bOutcome as Awaited<typeof b> | null };
  }

  it("never also posts it to a Ticket whose alert arrived meanwhile", async () => {
    const world = await heldWorld();
    let otherId = "";
    const { a, b } = await overlap(world, async () => {
      const other = world.store.seedTextTicket({ organizationId: "org-2", fromNumber: hankPhone, body: "help" });
      otherId = other.id;
      world.store.seedRelayAlert({ ticketId: other.id, body: `[#${other.number} Globex] help` });
    });

    expect(b).toEqual({ result: { status: "duplicate" } });
    expect(a).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.mailer.sent).toEqual([]);
    expect(world.store.messagesFor(otherId)).toEqual([]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });

  it("resumes on its own conversation, not a newer held one, and tells Kyle nothing", async () => {
    const world = await heldWorld();
    const { a, b } = await overlap(world, async () => {
      const newer = await world.desk.receiveClientText(clientText("are you hiring?", hankPhone));
      expect(newer.status).toBe("held");
      world.sms.sent.length = 0;
    });

    // B finds A's send still running: it settles nothing and Twilio retries it.
    expect(b).toMatchObject({ error: expect.any(Error) });
    expect(a).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.heldConversations.map((entry) => entry.state)).toEqual(["answered", "held"]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
  });

  it("never logs a rejection over it, so the answer is still recorded", async () => {
    const world = await heldWorld();
    const { a, b } = await overlap(world, async () => {
      // An alert whose send isn't confirmed yet: B's plain reply is refused.
      await world.store.startRelayAlert({
        ticketId: null,
        heldConversationId: world.conversation.id,
        messageId: null,
        body: "[held] pending",
        sentAt: "2026-12-02T15:00:00.000Z",
      });
    });

    expect(b).toEqual({ result: { status: "duplicate" } });
    expect(a).toMatchObject({ status: "answered" });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
  });
});

describe("ticket desk: a held answer racing an approve or ignore", () => {
  /** Run `settle` after the answer is authorized, right before its re-check. */
  function settleBeforeConfirm(world: Awaited<ReturnType<typeof heldWorld>>, settle: () => Promise<unknown>) {
    const confirm = world.store.confirmClientText.bind(world.store);
    let settled = false;
    world.store.confirmClientText = async (input) => {
      if (!settled) {
        settled = true;
        await settle();
      }
      return confirm(input);
    };
  }

  it("doesn't text the answer when the admin approves the conversation before its re-check", async () => {
    const world = await heldWorld();
    let ticketId = "";
    settleBeforeConfirm(world, async () => {
      const approved = await world.desk.approveHeldText({
        heldConversationId: world.conversation.id,
        admin: { id: "admin-1", email: "kyle@kygrsolutions.com" },
      });
      if (approved.status !== "approved") throw new Error("expected an approval");
      ticketId = approved.ticket.id;
    });

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    // The answer isn't sent as an answer: it goes to the new Ticket, like
    // any reply about an approved conversation.
    expect(result).toMatchObject({ status: "relayed", ticket: { id: ticketId } });
    expect(world.store.heldConversations[0].state).toBe("approved");
    expect(world.store.heldAnswersFor(world.conversation.id)).toEqual([]);
    expect(world.store.outboundTexts.filter((text) => text.kind === "answer")).toEqual([
      expect.objectContaining({ outcome: "revoked" }),
    ]);
    expect(world.store.messagesFor(ticketId).map((message) => message.body)).toEqual(["Yes, 9 to 1."]);
  });

  it("posts the answer on the new Ticket, without sending it again, when the admin approves while it is sent", async () => {
    const world = await heldWorld();
    const send = world.sms.send;
    let ticketId = "";
    world.sms.send = async (message) => {
      if (message.to === janePhone && message.body === "Yes, 9 to 1." && !ticketId) {
        const approved = await world.desk.approveHeldText({
          heldConversationId: world.conversation.id,
          admin: { id: "admin-1", email: "kyle@kygrsolutions.com" },
        });
        if (approved.status !== "approved") throw new Error("expected an approval");
        ticketId = approved.ticket.id;
      }
      return send(message);
    };

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    expect(result).toMatchObject({ status: "answered", conversation: { state: "approved" } });
    expect(world.sms.sent.filter((message) => message.body === "Yes, 9 to 1.")).toHaveLength(1);
    expect(world.store.messagesFor(ticketId)).toEqual([
      expect.objectContaining({ body: "Yes, 9 to 1.", visibility: "public", authorId: world.store.adminAuthor?.id }),
    ]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });

  it("doesn't text the answer when the admin ignores the conversation before its re-check", async () => {
    const world = await heldWorld();
    settleBeforeConfirm(world, () =>
      world.desk.ignoreHeldText({ heldConversationId: world.conversation.id, settledBy: "admin-1" }),
    );

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    expect(result).toEqual({ status: "rejected", reason: "held_ignored" });
    expect(world.sms.sent).toEqual([
      { to: testKylePhone, body: `Not sent: you dismissed ${world.label}, so nothing went to the client.` },
    ]);
    expect(world.store.heldConversations[0].state).toBe("ignored");
    expect(world.store.heldAnswersFor(world.conversation.id)).toEqual([]);
  });
});

describe("ticket desk: a client text that arrives while Kyle's answer is sent", () => {
  it("keeps the conversation held, so Kyle can still approve it", async () => {
    const world = await heldWorld();
    const send = world.sms.send;
    let joined = false;
    world.sms.send = async (message) => {
      if (message.to === janePhone && !joined) {
        joined = true;
        world.clock.set("2026-12-02T15:00:01.000Z");
        const later = await world.desk.receiveClientText(clientText("also, Sunday?"));
        expect(later).toMatchObject({ status: "held", conversation: { id: world.conversation.id } });
      }
      return send(message);
    };

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    expect(result).toMatchObject({ status: "answered", conversation: { state: "held" } });
    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual([
      "Yes, 9 to 1.",
    ]);
    expect(world.store.relayReplies.at(-1)).toMatchObject({ outcome: "answered" });

    const approved = await world.desk.receiveRelayReply(kyleText(`#ok ${world.label}`));
    expect(approved).toMatchObject({ status: "approved" });
  });
  it("keeps it held when the client's new text carries an earlier time than the one Kyle saw", async () => {
    const world = await heldWorld();
    const send = world.sms.send;
    let joined = false;
    world.sms.send = async (message) => {
      if (message.to === janePhone && !joined) {
        joined = true;
        // The app server's clock reads earlier for the second text.
        world.clock.set("2026-12-02T14:59:00.000Z");
        const later = await world.desk.receiveClientText(clientText("also, Sunday?"));
        expect(later).toMatchObject({ status: "held", conversation: { id: world.conversation.id } });
      }
      return send(message);
    };

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    expect(result).toMatchObject({ status: "answered", conversation: { state: "held" } });
    expect(world.store.heldConversations[0].state).toBe("held");
  });
});

describe("ticket desk: an answer that can't be texted to an answered conversation", () => {
  it("says the conversation stays answered, with no #ok hint", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));
    await world.store.recordTextKeywordConsent({
      phoneE164: janePhone,
      occurredAt: "2026-12-02T15:00:00.000Z",
      consent: false,
      keyword: "STOP",
    });
    world.sms.sent.length = 0;

    const result = await world.desk.receiveRelayReply(kyleText("And closed Sundays."));

    expect(result).toEqual({ status: "rejected", reason: "held_not_sendable" });
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not sent: I couldn't text your answer to Acme because they texted STOP. ${world.label} stays answered.`,
      },
    ]);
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
