import { describe, expect, it } from "vitest";
import { TEXT_ACKNOWLEDGEMENT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail, testKylePhone, triageResult } from "@/lib/ticketDesk/testing";

// The admin held-text tab (#181, spec #176, ADR-0003): Kyle's backstop for
// held texts he missed on his phone. Approve opens the Ticket like `#ok`
// but sends Kyle no numbered alert (he acted himself); Ignore only marks it.
const janePhone = "+14785550101";
const admin = { id: "admin-1", email: testAdminEmail };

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
  return { from, body, providerMessageId: `SMheldadmin${sid}`, mediaCount: 0 };
}
function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SMheldadminkyle${sid}` };
}

async function heldWorld(texts: string[] = ["The contact form is broken"]) {
  const world = setup();
  let conversation = null;
  for (const [index, body] of texts.entries()) {
    world.clock.set(`2026-12-02T15:0${index}:00.000Z`);
    const held = await world.desk.receiveClientText(clientText(body));
    if (held.status !== "held") throw new Error("expected a held text");
    conversation = held.conversation;
  }
  world.clock.set("2026-12-02T16:00:00.000Z");
  world.sms.sent.length = 0;
  return { ...world, conversation: conversation! };
}

describe("ticket desk: approving a held text from the admin", () => {
  it("opens one Ticket from every held text and sends the client the bare acknowledgement", async () => {
    const world = await heldWorld(["The contact form is broken", "It shows an error on submit"]);

    const result = await world.desk.approveHeldText({ heldConversationId: world.conversation.id, admin });

    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
    expect([...world.store.tickets.values()]).toEqual([
      expect.objectContaining({ id: result.ticket.id, channel: "text", title: "The contact form is broken" }),
    ]);
    // Only the later held text joins as a message: no reply row for Kyle.
    expect(world.store.messagesFor(result.ticket.id).map((message) => message.body)).toEqual([
      "It shows an error on submit",
    ]);
    expect(world.store.heldConversations).toEqual([
      expect.objectContaining({ state: "approved", ticketId: result.ticket.id }),
    ]);
    expect(world.store.heldSettledBy(world.conversation.id)).toBe("admin-1");
    expect(world.sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
    expect(world.store.relayReplies).toEqual([]);
  });

  it("runs triage and the Notion task after the response, with no numbered alert to Kyle", async () => {
    const world = await heldWorld();
    world.triage.next = { triage: triageResult({ suggested_priority: "urgent" }), hasScope: false };

    const result = await world.desk.approveHeldText({ heldConversationId: world.conversation.id, admin });
    if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);

    expect(world.triage.requests).toEqual([]);
    expect(world.notion.tasks.size).toBe(0);

    await result.followUp();

    const ticket = world.store.tickets.get(result.ticket.id)!;
    expect(ticket.aiTriagedAt).not.toBeNull();
    expect(ticket.priority).toBe("urgent");
    expect(world.notion.taskFor(ticket.id)).toMatchObject({ title: "The contact form is broken" });
    expect(world.sms.sent.filter((message) => message.to === testKylePhone)).toEqual([]);
    expect(world.store.followUps.get(ticket.id)).toMatchObject({ kind: "approval", done: true });
  });

  it("opens one Ticket when approved twice", async () => {
    const world = await heldWorld();
    const first = await world.desk.approveHeldText({ heldConversationId: world.conversation.id, admin });
    if (first.status !== "approved") throw new Error(`expected approved, got ${first.status}`);
    await first.followUp();

    const second = await world.desk.approveHeldText({ heldConversationId: world.conversation.id, admin });

    expect(second).toMatchObject({ status: "already_approved", ticket: { id: first.ticket.id } });
    expect(world.store.tickets.size).toBe(1);
    expect(world.sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
  });

  it("leaves an answered or ignored conversation as it is", async () => {
    const answered = await heldWorld();
    await answered.desk.receiveRelayReply(kyleText("You're welcome!"));
    expect(
      await answered.desk.approveHeldText({ heldConversationId: answered.conversation.id, admin }),
    ).toEqual({ status: "already_settled", state: "answered" });

    const ignored = await heldWorld();
    await ignored.desk.receiveRelayReply(kyleText("IGNORE"));
    expect(
      await ignored.desk.approveHeldText({ heldConversationId: ignored.conversation.id, admin }),
    ).toEqual({ status: "already_settled", state: "ignored" });
    expect(ignored.store.tickets.size).toBe(0);
    expect(ignored.sms.sent).toEqual([]);
  });

  it("reports a conversation that doesn't exist", async () => {
    const world = setup();

    expect(await world.desk.approveHeldText({ heldConversationId: "missing", admin })).toEqual({
      status: "not_found",
    });
  });
});
