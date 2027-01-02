import { describe, expect, it } from "vitest";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const strangerPhone = "+14785550999";
const kyle = { id: "admin-1", email: "kyle@kygrsolutions.com" };

type World = ReturnType<typeof createTestDesk>;

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan" });
  world.store.addOrganization({ id: "org-2", name: "Globex" });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addContactPhone({ organizationId: "org-2", contactName: "Bob Roe", phoneE164: "+14785550102" });
  return world;
}

let sid = 0;
async function text(world: World, body: string, at: string, from = janePhone) {
  sid += 1;
  world.clock.set(at);
  return world.desk.receiveClientText({ from, to: "+14787775799", body, providerMessageId: `SMseen${sid}`, mediaCount: 0 });
}

let request = 0;
function reply(seen: { throughId: string; textCount: number } | null, requestId?: string) {
  request += 1;
  return {
    organizationId: "org-1",
    author: kyle,
    body: "Looking now",
    requestId: requestId ?? `00000000-0000-4000-8000-${String(request).padStart(12, "0")}`,
    expectedTo: janePhone,
    seen,
  };
}

/** What the Inbox page shows right now. */
function seenNow(world: World, organizationId = "org-1") {
  const inbound = world.store.conversationFor(organizationId).filter((m) => m.direction === "in");
  return { throughId: inbound.at(-1)!.id, textCount: inbound.length };
}

function group(world: World) {
  return { organizationId: "org-1", pendingGroupId: world.store.conversationFor("org-1")[0].pendingGroupId! };
}

function states(world: World) {
  return world.store
    .conversationFor("org-1")
    .filter((m) => m.direction === "in")
    .map((m) => [m.body, m.pendingState]);
}

const clientTexts = (world: World) => world.sms.sent.filter((m) => m.to !== testKylePhone);

async function staleView() {
  const world = setup();
  await text(world, "seen", "2027-01-02T10:00:00.000Z");
  const seen = seenNow(world);
  await text(world, "unseen", "2027-01-02T10:05:00.000Z");
  world.clock.set("2027-01-02T10:10:00.000Z");
  return { world, seen };
}

async function backdated() {
  const world = setup();
  const unknown = await text(world, "older, assigned later", "2027-01-02T09:00:00.000Z", strangerPhone);
  if (unknown.status !== "unmatched") throw new Error(unknown.status);
  await text(world, "seen", "2027-01-02T10:00:00.000Z");
  const seen = seenNow(world);
  world.clock.set("2027-01-02T10:10:00.000Z");
  await world.desk.assignUnmatchedText({
    unmatchedTextId: unknown.unmatchedText.id,
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
    contactName: "Sam",
  });
  return { world, seen };
}

describe("ticket desk: Inbox actions only touch texts Kyle saw", () => {
  it("answers only the texts up to the newest one shown", async () => {
    const { world, seen } = await staleView();
    expect(await world.desk.replyInConversation(reply(seen))).toMatchObject({ status: "sent", to: janePhone });
    expect(states(world)).toEqual([["seen", "answered"], ["unseen", "pending"]]);
  });

  it("breaks a tie in time by order, as the database does by id", async () => {
    const world = setup();
    await text(world, "seen", "2027-01-02T10:00:00.000Z");
    const seen = seenNow(world);
    await text(world, "unseen", "2027-01-02T10:00:00.000Z");
    expect(await world.desk.dismissPendingTexts({ ...group(world), seen })).toEqual({ status: "archived" });
    expect(states(world)).toEqual([["seen", "archived"], ["unseen", "pending"]]);
  });

  it("keeps a repeated requestId idempotent and Try again bounded to the same texts", async () => {
    const { world, seen } = await staleView();
    const attempt = reply(seen);
    const first = await world.desk.replyInConversation(attempt);
    if (first.status !== "sent") throw new Error(first.status);
    expect(await world.desk.replyInConversation({ ...attempt, seen: seenNow(world) })).toEqual({
      status: "duplicate",
      conversationMessageId: first.conversationMessageId,
    });
    expect(await world.desk.replyInConversation({ ...attempt, seen: null })).toMatchObject({ status: "duplicate" });

    const row = world.store.conversationMessages.find((m) => m.id === first.conversationMessageId)!;
    await world.desk.recordTextDelivery({ providerMessageId: row.providerMessageId!, status: "undelivered", errorCode: "30003" });
    expect(
      await world.desk.retryText({ organizationId: "org-1", conversationMessageId: row.id, author: kyle }),
    ).toMatchObject({ status: "sent" });
    expect(states(world)).toEqual([["seen", "answered"], ["unseen", "pending"]]);
  });

  it("archives only the texts up to the newest one shown, and is safe to repeat", async () => {
    const { world, seen } = await staleView();
    expect(await world.desk.dismissPendingTexts({ ...group(world), seen })).toEqual({ status: "archived" });
    expect(await world.desk.dismissPendingTexts({ ...group(world), seen })).toEqual({ status: "already_handled" });
    expect(states(world)).toEqual([["seen", "archived"], ["unseen", "pending"]]);
  });

  it("refuses Convert and Add to Ticket while the group has an unseen text, then takes the whole group", async () => {
    const { world, seen } = await staleView();
    const ticket = world.store.seedTicket({ organizationId: "org-1", status: "done" });
    const convert = { ...group(world), title: null, actor: kyle };
    expect(await world.desk.convertPendingTexts({ ...convert, seen })).toEqual({ status: "stale_view" });
    expect(await world.desk.attachPendingTexts({ ...group(world), ticketId: ticket.id, seen })).toEqual({
      status: "stale_view",
    });
    expect(states(world)).toEqual([["seen", "pending"], ["unseen", "pending"]]);
    expect(world.store.tickets.size).toBe(1);

    const fresh = seenNow(world);
    const converted = await world.desk.convertPendingTexts({ ...convert, seen: fresh });
    if (converted.status !== "converted") throw new Error(converted.status);
    expect(states(world)).toEqual([["seen", "converted"], ["unseen", "converted"]]);
    // A double-submit still gets the first result.
    expect(await world.desk.convertPendingTexts({ ...convert, seen: fresh })).toMatchObject({
      status: "already_in_ticket",
      ticketId: converted.ticket.id,
    });
    expect(await world.desk.attachPendingTexts({ ...group(world), ticketId: ticket.id, seen })).toEqual({
      status: "already_in_ticket",
      ticketId: converted.ticket.id,
    });
  });

  it("refuses every action when an older text was assigned from Unmatched since", async () => {
    const { world, seen } = await backdated();
    const ticket = world.store.seedTicket({ organizationId: "org-1", status: "done" });
    const stale = { status: "stale_view" };
    expect(await world.desk.replyInConversation(reply(seen))).toEqual(stale);
    expect(await world.desk.dismissPendingTexts({ ...group(world), seen })).toEqual(stale);
    expect(await world.desk.convertPendingTexts({ ...group(world), title: null, actor: kyle, seen })).toEqual(stale);
    expect(await world.desk.attachPendingTexts({ ...group(world), ticketId: ticket.id, seen })).toEqual(stale);
    expect(clientTexts(world).filter((m) => m.to === janePhone)).toEqual([]);
    expect(states(world)).toEqual([["older, assigned later", "pending"], ["seen", "pending"]]);

    expect(await world.desk.replyInConversation(reply(seenNow(world)))).toMatchObject({ status: "sent" });
    expect(states(world)).toEqual([["older, assigned later", "answered"], ["seen", "answered"]]);
  });

  it("refuses every action with no text ID or another client's", async () => {
    const { world } = await staleView();
    await text(world, "elsewhere", "2027-01-02T10:20:00.000Z", "+14785550102");
    const ticket = world.store.seedTicket({ organizationId: "org-1", status: "done" });
    for (const seen of [null, seenNow(world, "org-2")]) {
      const stale = { status: "stale_view" };
      expect(await world.desk.replyInConversation(reply(seen))).toEqual(stale);
      expect(await world.desk.dismissPendingTexts({ ...group(world), seen })).toEqual(stale);
      expect(await world.desk.convertPendingTexts({ ...group(world), title: null, actor: kyle, seen })).toEqual(stale);
      expect(await world.desk.attachPendingTexts({ ...group(world), ticketId: ticket.id, seen })).toEqual(stale);
    }
    expect(clientTexts(world)).toEqual([]);
    expect(states(world)).toEqual([["seen", "pending"], ["unseen", "pending"]]);
  });
});
