import { describe, expect, it } from "vitest";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

// The daily backstop for Kyle's held answers whose request died mid-way
// (council round 2): Twilio's retries all land within seconds, so an
// answer left `authorized` or `sending` is settled by the cron sweep. It
// never sends anything to the client.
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
function clientText(body: string) {
  sid += 1;
  return { from: janePhone, body, providerMessageId: `SMbackstopclient${sid}`, mediaCount: 0 };
}
function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SMbackstopkyle${sid}` };
}

async function heldWorld() {
  const world = setup();
  const held = await world.desk.receiveClientText(clientText("are you open Saturday?"));
  if (held.status !== "held") throw new Error("expected a held text");
  world.sms.sent.length = 0;
  return { ...world, conversation: held.conversation, label: `H${held.conversation.number}` };
}

const never = () => new Promise<never>(() => {});

/** Kyle answers; the request dies right before the re-check. */
async function dieBeforeConfirm(world: Awaited<ReturnType<typeof heldWorld>>, body = "Yes, 9 to 1.") {
  const confirm = world.store.confirmClientText.bind(world.store);
  world.store.confirmClientText = never;
  void world.desk.receiveRelayReply(kyleText(body));
  await new Promise((resolve) => setTimeout(resolve, 0));
  world.store.confirmClientText = confirm;
}

/** Kyle answers; the request dies while Twilio has the text. */
async function dieMidSend(world: Awaited<ReturnType<typeof heldWorld>>, body = "Yes, 9 to 1.") {
  const send = world.sms.send;
  world.sms.send = never;
  void world.desk.receiveRelayReply(kyleText(body));
  await new Promise((resolve) => setTimeout(resolve, 0));
  world.sms.send = send;
}

describe("ticket desk: the daily backstop for a held answer whose request died", () => {
  it("revokes one that was never confirmed and tells Kyle it wasn't sent", async () => {
    const world = await heldWorld();
    await dieBeforeConfirm(world);
    world.clock.set("2026-12-03T09:00:00.000Z");

    const result = await world.desk.settleStaleHeldAnswers();

    expect(result).toEqual({ settled: 1, errors: 0 });
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not sent: I couldn't text your answer to Acme because the text didn't go through. ${world.label} is still waiting. Reply #ok ${world.label} to make it a ticket.`,
      },
    ]);
    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.store.heldAnswersFor(world.conversation.id)).toEqual([]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "held_not_sendable" }),
    ]);

    // Settled once: the next sweep finds nothing.
    world.sms.sent.length = 0;
    expect(await world.desk.settleStaleHeldAnswers()).toEqual({ settled: 0, errors: 0 });
    expect(world.sms.sent).toEqual([]);
  });

  it("doesn't call a conversation approved since then still waiting", async () => {
    const world = await heldWorld();
    await dieBeforeConfirm(world);
    await world.desk.approveHeldText({
      heldConversationId: world.conversation.id,
      admin: { id: "admin-1", email: "kyle@kygrsolutions.com" },
    });
    world.clock.set("2026-12-03T09:00:00.000Z");
    world.sms.sent.length = 0;

    await world.desk.settleStaleHeldAnswers();

    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Not sent: I couldn't text your answer to Acme because the text didn't go through. ${world.label} is a ticket now, so reply there.`,
      },
    ]);
  });

  it("records one cut off mid-send as an uncertain answer, never resending it", async () => {
    const world = await heldWorld();
    await dieMidSend(world);
    world.clock.set("2026-12-03T09:00:00.000Z");

    const result = await world.desk.settleStaleHeldAnswers();

    expect(result).toEqual({ settled: 1, errors: 0 });
    expect(world.sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `Check ${world.label}: your answer to Acme may not have arrived. I won't send it again, so text them yourself if they don't reply.`,
      },
    ]);
    expect(world.store.heldConversations[0].state).toBe("answered");
    expect(world.store.heldAnswersFor(world.conversation.id).map((answer) => answer.body)).toEqual([
      "Yes, 9 to 1.",
    ]);
    expect(world.store.relayReplies).toEqual([expect.objectContaining({ outcome: "answered" })]);
  });

  it("keeps the conversation held when the client texted again after the answer", async () => {
    const world = await heldWorld();
    await dieMidSend(world);
    world.clock.set("2026-12-02T15:00:30.000Z");
    await world.desk.receiveClientText(clientText("also, Sunday?"));
    world.clock.set("2026-12-03T09:00:00.000Z");
    world.sms.sent.length = 0;

    await world.desk.settleStaleHeldAnswers();

    expect(world.store.heldConversations[0].state).toBe("held");
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });

  it("leaves an answer still inside its send reservation alone", async () => {
    const world = await heldWorld();
    await dieMidSend(world);
    world.clock.set("2026-12-02T15:00:30.000Z");

    expect(await world.desk.settleStaleHeldAnswers()).toEqual({ settled: 0, errors: 0 });
    expect(world.sms.sent).toEqual([]);
    expect(world.store.relayReplies).toEqual([]);
  });

  it("leaves an answer that was already recorded alone", async () => {
    const world = await heldWorld();
    await world.desk.receiveRelayReply(kyleText("Yes, 9 to 1."));
    world.clock.set("2026-12-03T09:00:00.000Z");
    world.sms.sent.length = 0;

    expect(await world.desk.settleStaleHeldAnswers()).toEqual({ settled: 0, errors: 0 });
    expect(world.sms.sent).toEqual([]);
    expect(world.store.heldAnswersFor(world.conversation.id)).toHaveLength(1);
  });
});
