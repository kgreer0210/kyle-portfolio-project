import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

// Held-text answers, council round 3 (spec #176, ADR-0003): a released
// send keeps its conversation; every answer row fences its reply; a
// refusal is settled with its log row; the backstop settles every unlogged
// answer; an uncertain send is never marked not sent.
const janePhone = "+14785550101";
const hankPhone = "+14785550301";
const peterPhone = "+14785550401";
const kyle = { id: "admin-1", email: testAdminEmail };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: ["jane@acme.com"],
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addOrganization({ id: "org-2", name: "Globex", billingType: null, memberEmails: ["hank@globex.com"] });
  world.store.addContactPhone({ organizationId: "org-2", contactName: "Hank", phoneE164: hankPhone });
  world.store.addOrganization({ id: "org-3", name: "Initech", billingType: null, memberEmails: ["peter@initech.com"] });
  world.store.addContactPhone({ organizationId: "org-3", contactName: "Peter", phoneE164: peterPhone });
  return world;
}

let sid = 0;
function clientText(body: string, from = janePhone) {
  sid += 1;
  return { from, body, providerMessageId: `SMr3client${sid}`, mediaCount: 0 };
}
function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SMr3kyle${sid}` };
}

async function heldWorld() {
  const world = setup();
  const held = await world.desk.receiveClientText(clientText("are you open Saturday?"));
  if (held.status !== "held") throw new Error("expected a held text");
  world.sms.sent.length = 0;
  return { ...world, conversation: held.conversation, label: `H${held.conversation.number}` };
}
type World = Awaited<ReturnType<typeof heldWorld>>;

/** Make the answer's re-check fail `times` times, as a database error. */
function failConfirm(world: World, times = Infinity) {
  const confirm = world.store.confirmClientText.bind(world.store);
  let failures = 0;
  world.store.confirmClientText = async (input) => {
    if (failures < times) {
      failures += 1;
      throw new Error("database unavailable");
    }
    return confirm(input);
  };
}

/** Run `settle` after the answer is authorized, right before its re-check. */
function settleBeforeConfirm(world: World, settle: () => Promise<unknown>) {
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: a released held answer keeps its conversation", () => {
  it("resumes on H7 when a newer Ticket alert and a newer held alert arrived before the retry", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    failConfirm(world, 1);
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.sms.sent).toEqual([]);
    // Meanwhile: a Ticket alert, then a held alert, both newer than H7's.
    const ticket = world.store.seedTextTicket({ organizationId: "org-2", fromNumber: hankPhone, body: "help" });
    world.store.seedRelayAlert({ ticketId: ticket.id, body: `[#${ticket.number} Globex] help`, sentAt: "2026-12-02T15:00:20.000Z" });
    world.clock.set("2026-12-02T15:00:30.000Z");
    const newer = await world.desk.receiveClientText(clientText("are you hiring?", peterPhone));
    if (newer.status !== "held") throw new Error("expected a held text");
    world.sms.sent.length = 0;

    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toMatchObject({ status: "answered", conversation: { id: world.conversation.id } });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: "Yes, 9 to 1." }]);
    expect(world.store.messagesFor(ticket.id).filter((message) => message.body === "Yes, 9 to 1.")).toEqual([]);
    expect(world.store.heldAnswersFor(newer.conversation.id)).toEqual([]);
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual(["Yes, 9 to 1."]);
    expect(world.store.outboundTexts.filter((text) => text.kind === "answer")).toEqual([
      expect.objectContaining({ heldConversationId: world.conversation.id, outcome: "sent" }),
    ]);
  });

  it("is settled by the backstop with the not-sent notice when every retry failed", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    failConfirm(world);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    }
    world.clock.set("2026-12-03T09:00:00.000Z");

    const result = await world.desk.settleStaleHeldAnswers();

    expect(result).toEqual({ settled: 1, errors: 0 });
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not sent: I couldn't text your answer to Acme because the text didn't go through. ${world.label} is still waiting. Reply #ok ${world.label} to make it a ticket.`,
      },
    ]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "held_not_sendable" }),
    ]);
    expect(world.store.heldConversations[0].state).toBe("held");
  });
});

describe("ticket desk: a revoked held answer still fences its reply", () => {
  it("never posts or delivers an overlapping delivery routed to another Ticket", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    // Delivery B finds no answer send, then waits.
    const find = world.store.findHeldAnswerSend.bind(world.store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    world.store.findHeldAnswerSend = async (providerMessageId) => {
      calls += 1;
      const call = calls;
      const found = await find(providerMessageId);
      if (call === 1) await gate;
      return found;
    };
    const b = world.desk.receiveRelayReply(reply).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    // Delivery A: the admin dismisses H7 before the re-check, so its send is
    // revoked. Before A logs the rejection, a Ticket alert arrives and B routes.
    settleBeforeConfirm(world, () =>
      world.desk.ignoreHeldText({ heldConversationId: world.conversation.id, settledBy: kyle.id }),
    );
    let ticketId = "";
    const record = world.store.recordRelayReply.bind(world.store);
    let bOutcome: Awaited<typeof b> | null = null;
    world.store.recordRelayReply = async (...args) => {
      if (!bOutcome) {
        const ticket = world.store.seedTextTicket({ organizationId: "org-2", fromNumber: hankPhone, body: "help" });
        ticketId = ticket.id;
        world.store.seedRelayAlert({ ticketId: ticket.id, body: `[#${ticket.number} Globex] help` });
        release();
        bOutcome = await b;
      }
      return record(...args);
    };

    const a = await world.desk.receiveRelayReply(reply);

    expect(bOutcome).toEqual({ result: { status: "duplicate" } });
    expect(a).toEqual({ status: "rejected", reason: "held_ignored" });
    expect(world.store.messagesFor(ticketId).filter((message) => message.body === "Yes, 9 to 1.")).toEqual([]);
    expect(world.sms.sent.filter((message) => message.to === hankPhone)).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", heldConversationId: world.conversation.id }),
    ]);
  });
});

describe("ticket desk: a held answer Twilio refused", () => {
  function refuseJane(world: World) {
    const send = world.sms.send;
    world.sms.send = async (message) => {
      if (message.to !== janePhone) return send(message);
      world.sms.failing = true;
      try {
        return await send(message);
      } finally {
        world.sms.failing = false;
      }
    };
  }

  it("is settled not sent with its log row and Kyle's notice, even when the result save fails", async () => {
    const world = await heldWorld();
    refuseJane(world);
    world.store.recordClientTextResult = async () => {
      throw new Error("database unavailable");
    };

    const result = await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));

    expect(result).toEqual({ status: "rejected", reason: "held_not_sendable" });
    expect(world.store.outboundTexts).toEqual([expect.objectContaining({ kind: "answer", outcome: "not_sent" })]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "held_not_sendable" }),
    ]);
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not sent: I couldn't text your answer to Acme because the text didn't go through. ${world.label} is still waiting. Reply #ok ${world.label} to make it a ticket.`,
      },
    ]);
  });

  it("throws when the refusal's log row can't be saved, and the retry settles it without resending", async () => {
    const world = await heldWorld();
    refuseJane(world);
    const reply = kyleText("Yes, 9 to 1.");
    const record = world.store.recordRelayReply.bind(world.store);
    let interrupted = false;
    world.store.recordRelayReply = async (...args) => {
      if (!interrupted) {
        interrupted = true;
        world.store.interruptNextIntake = true;
      }
      return record(...args);
    };

    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);
    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toEqual({ status: "rejected", reason: "held_not_sendable" });
    expect(world.store.outboundTexts).toEqual([expect.objectContaining({ kind: "answer", outcome: "not_sent" })]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "held_not_sendable" }),
    ]);
    expect(world.sms.sent.filter((message) => message.to === janePhone)).toEqual([]);
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toHaveLength(1);
  });
});

describe("ticket desk: the backstop settles every unlogged held answer", () => {
  it("records a sent answer whose log row was lost as answered, telling no one", async () => {
    const world = await heldWorld();
    world.store.interruptNextIntake = true; // the answer's write fails after the send
    await expect(world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."))).rejects.toThrow();
    world.clock.set("2026-12-03T09:00:00.000Z");
    world.sms.sent.length = 0;

    const result = await world.desk.settleStaleHeldAnswers();

    expect(result).toEqual({ settled: 1, errors: 0 });
    expect(world.sms.sent).toEqual([]);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual(["Yes, 9 to 1."]);
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
    expect(await world.desk.settleStaleHeldAnswers()).toEqual({ settled: 0, errors: 0 });
  });

  it("keeps it held when the client texted again after the answer", async () => {
    const world = await heldWorld();
    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."))).rejects.toThrow();
    world.clock.set("2026-12-02T15:00:30.000Z");
    await world.desk.receiveClientText(clientText("also, Sunday?"));
    world.clock.set("2026-12-03T09:00:00.000Z");
    world.sms.sent.length = 0;

    await world.desk.settleStaleHeldAnswers();

    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.sms.sent).toEqual([]);
  });

  it("logs a revoked answer whose rejection was lost and tells Kyle it wasn't sent", async () => {
    const world = await heldWorld();
    settleBeforeConfirm(world, async () => {
      await world.desk.ignoreHeldText({ heldConversationId: world.conversation.id, settledBy: kyle.id });
      world.store.interruptNextIntake = true; // the rejection's log row fails
    });
    await expect(world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."))).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);
    world.clock.set("2026-12-03T09:00:00.000Z");
    world.sms.sent.length = 0;

    const result = await world.desk.settleStaleHeldAnswers();

    expect(result).toEqual({ settled: 1, errors: 0 });
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "held_not_sendable" }),
    ]);
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not sent: I couldn't text your answer to Acme because the text didn't go through. You dismissed ${world.label}.`,
      },
    ]);
    expect(await world.desk.settleStaleHeldAnswers()).toEqual({ settled: 0, errors: 0 });
  });
});

describe("ticket desk: a late approve whose author lookup fails", () => {
  it("throws, then the retry posts the answer on the Ticket without texting it again", async () => {
    const world = await heldWorld();
    const reply = kyleText("Yes, 9 to 1.");
    const send = world.sms.send;
    let ticketId = "";
    world.sms.send = async (message) => {
      if (message.to === janePhone && message.body === "Yes, 9 to 1." && !ticketId) {
        const approved = await world.desk.approveHeldText({ heldConversationId: world.conversation.id, admin: kyle });
        if (approved.status !== "approved") throw new Error("expected an approval");
        ticketId = approved.ticket.id;
      }
      return send(message);
    };
    const findAuthor = world.store.findAdminAuthor.bind(world.store);
    let lookups = 0;
    world.store.findAdminAuthor = async () => {
      lookups += 1;
      if (lookups === 1) throw new Error("database unavailable");
      return findAuthor();
    };

    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);
    const retried = await world.desk.receiveRelayReply(reply);

    expect(retried).toMatchObject({ status: "answered", conversation: { state: "approved" } });
    expect(world.sms.sent.filter((message) => message.body === "Yes, 9 to 1.")).toHaveLength(1);
    expect(world.store.messagesFor(ticketId)).toEqual([
      expect.objectContaining({ body: "Yes, 9 to 1.", visibility: "public", authorId: world.store.adminAuthor?.id }),
    ]);
  });
});

describe("ticket desk: a client text whose send is uncertain", () => {
  it("stays sending, never marked not sent", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone, body: "The form is broken" });
    world.sms.timingOut = true;
    vi.spyOn(console, "error").mockImplementation(() => {});

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(world.store.outboundTexts).toEqual([expect.objectContaining({ kind: "reply", outcome: "sending" })]);
  });

  it("counts a welcome whose send timed out as sent, so it is never resent", async () => {
    const world = setup();
    world.sms.timingOut = true;
    vi.spyOn(console, "error").mockImplementation(() => {});

    await world.desk.welcomeContactNumber(janePhone);
    world.sms.timingOut = false;
    const again = await world.desk.welcomeContactNumber(janePhone);

    expect(again).toEqual({ status: "already_sent" });
    expect(world.sms.sent).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);
  });
});
