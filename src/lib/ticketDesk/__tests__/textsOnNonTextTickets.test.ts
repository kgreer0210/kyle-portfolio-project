import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDesk, testAdminEmail, testKylePhone, testSiteUrl } from "@/lib/ticketDesk/testing";
import type { TicketChannel } from "@/types/crm";

const janePhone = "+14785550101";
const samPhone = "+14785550102";
const kyle = { id: "admin-1", email: testAdminEmail };
const jane = { id: "user-1", email: "jane@acme.com" };

function setup(memberEmails = [jane.email]) {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan", memberEmails });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Sam Roe", phoneE164: samPhone });
  return world;
}
type World = ReturnType<typeof setup>;

let sid = 0;
const textIn = (world: World, from = janePhone, body = "Any news?") =>
  world.desk.receiveClientText({ from, body, providerMessageId: `SMin${(sid += 1)}`, mediaCount: 0 });
const seed = (world: World, channel: TicketChannel, lastActivityAt = "2026-12-01T12:00:00.000Z") =>
  world.store.seedTicket({ organizationId: "org-1", channel, lastActivityAt });

async function textedInto(world: World, channel: TicketChannel) {
  const ticket = seed(world, channel);
  expect(await textIn(world)).toMatchObject({ status: "joined", ticket: { id: ticket.id } });
  return ticket;
}
async function attach(world: World, ticketId: string) {
  const group = world.store.conversationFor("org-1").find((entry) => entry.pendingState === "pending")?.pendingGroupId;
  if (!group) throw new Error("expected a Pending text");
  return world.desk.attachPendingTexts({ organizationId: "org-1", pendingGroupId: group, ticketId });
}
async function reply(world: World, ticketId: string, visibility: "public" | "internal" = "public") {
  const result = await world.desk.recordKyleReply({ ticketId, author: kyle, body: "On it", channel: "portal", visibility });
  if (result.status !== "posted") throw new Error(`expected a posted reply, got ${result.status}`);
  return result.messageId;
}
const retry = (world: World, ticketId: string, messageId: string) =>
  world.desk.retryReplyDelivery({ ticketId, messageId, author: kyle });
const delivery = (world: World, messageId: string) => world.store.deliveries.find((row) => row.messageId === messageId);
const clientTexts = (world: World) => world.sms.sent.filter((message) => message.to !== testKylePhone);
const outbound = (world: World) => world.store.conversationFor("org-1").filter((entry) => entry.direction === "out");
const stop = (world: World) =>
  world.store.recordTextKeywordConsent({ phoneE164: janePhone, consent: false, keyword: "STOP", occurredAt: world.clock.now().toISOString() });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ticket desk: a client text while a Logged ticket is open", () => {
  it("stays a Pending text, and the alert links to the Inbox, when only Logged tickets are open", async () => {
    const world = setup();
    const logged = world.store.seedTicket({ organizationId: "org-1", channel: "logged", status: "waiting_on_client" });

    expect(await textIn(world)).toMatchObject({ status: "pending", organizationId: "org-1" });
    expect(world.store.messagesFor(logged.id)).toEqual([]);
    expect(world.store.tickets.get(logged.id)?.status).toBe("waiting_on_client");
    expect(world.sms.sent.map((message) => message.body)).toEqual([
      `[Acme · Jane Doe] Any news?\n${testSiteUrl}/admin/inbox/org-1`,
    ]);
  });

  it("joins the most recently active open Ticket that isn't Logged", async () => {
    const world = setup();
    seed(world, "email", "2026-11-20T12:00:00.000Z");
    const portal = seed(world, "portal", "2026-11-25T12:00:00.000Z");
    seed(world, "logged", "2026-12-01T12:00:00.000Z");

    expect(await textIn(world)).toMatchObject({ status: "joined", ticket: { id: portal.id } });
  });

  it("can still be added to a Logged ticket by hand, and that Ticket stays silent", async () => {
    const world = setup();
    await textIn(world);
    const logged = seed(world, "logged");

    expect(await attach(world, logged.id)).toMatchObject({ status: "attached" });
    await reply(world, logged.id);
    await world.desk.setTicketState({ ticketId: logged.id, status: "done", actorId: kyle.id });
    expect(clientTexts(world)).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
    expect(outbound(world)).toEqual([]);
  });
});

describe.each(["portal", "email"] as const)("ticket desk: Kyle's reply on a %s Ticket a client texted into", (channel) => {
  it("goes by text to the number that last texted about it", async () => {
    const world = setup();
    const ticket = await textedInto(world, channel);
    world.clock.set("2026-12-02T15:05:00.000Z");
    await textIn(world, samPhone, "Me too");

    const id = await reply(world, ticket.id);
    expect(clientTexts(world)).toEqual([
      { to: samPhone, body: "On it", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` },
    ]);
    expect(world.mailer.sent).toEqual([]);
    expect(outbound(world)).toEqual([
      expect.objectContaining({ ticketId: ticket.id, ticketMessageId: id, deliveryStatus: "queued" }),
    ]);
    expect(delivery(world, id)).toMatchObject({ status: "sent" });
  });

  it("goes by text when Kyle added the texts by hand", async () => {
    const world = setup();
    await textIn(world);
    const ticket = seed(world, channel);
    await attach(world, ticket.id);

    await reply(world, ticket.id);
    expect(clientTexts(world)).toEqual([expect.objectContaining({ to: janePhone })]);
  });

  it.each(["stop", "off", "removed", "refused", "disabled"] as const)("falls back to email (%s)", async (why) => {
    const world = setup();
    const ticket = await textedInto(world, channel);
    if (why === "stop") await stop(world);
    if (why === "off") world.store.contactPhones[0].textingEnabled = false;
    if (why === "removed") world.store.removeContactPhone(janePhone);
    if (why === "refused") world.sms.failing = true;
    if (why === "disabled") world.sms.disabled = true;

    const id = await reply(world, ticket.id);
    expect(clientTexts(world)).toEqual([]);
    expect(world.mailer.sentOf("reply")).toEqual([expect.objectContaining({ to: [jane.email], body: "On it" })]);
    expect(outbound(world)).toEqual([
      expect.objectContaining({ ticketMessageId: id, deliveryStatus: "email_fallback" }),
    ]);
  });

  it("is texted again by Try again after the text and the email both failed", async () => {
    const world = setup();
    const ticket = await textedInto(world, channel);
    world.sms.failing = true;
    world.mailer.refusing = ["portal"];
    const id = await reply(world, ticket.id);
    expect(delivery(world, id)).toMatchObject({ status: "failed" });
    world.sms.failing = false;

    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(clientTexts(world)).toEqual([expect.objectContaining({ to: janePhone, body: "On it" })]);
  });

  it("records a refused text with nobody to email as a failure", async () => {
    const world = setup([]);
    const ticket = await textedInto(world, channel);
    world.sms.failing = true;
    expect(delivery(world, await reply(world, ticket.id))).toMatchObject({ status: "failed", failure: "text" });
  });

  it("resends a text Twilio couldn't deliver", async () => {
    const world = setup();
    const ticket = await textedInto(world, channel);
    await reply(world, ticket.id);
    const [sent] = outbound(world);
    await world.desk.recordTextDelivery({ providerMessageId: sent.providerMessageId!, status: "undelivered", errorCode: "30003" });

    expect(await world.desk.retryText({ organizationId: "org-1", conversationMessageId: sent.id, author: kyle })).toMatchObject({
      status: "sent",
    });
    expect(clientTexts(world)).toHaveLength(2);
  });

  it("emails when it can't tell whether the client texted", async () => {
    const world = setup();
    const ticket = await textedInto(world, channel);
    vi.spyOn(world.store, "findTextNumberForTicket").mockRejectedValue(new Error("lookup failed"));
    vi.spyOn(world.store, "authorizeClientText").mockRejectedValue(new Error("lookup failed"));

    await reply(world, ticket.id);
    expect(clientTexts(world)).toEqual([]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
  });

  it("still emails the Done notice, and never texts internal notes or a client's reply", async () => {
    const world = setup([jane.email, "sam@acme.com"]);
    const ticket = await textedInto(world, channel);
    await reply(world, ticket.id, "internal");
    await world.desk.recordClientReply({ ticketId: ticket.id, author: jane, body: "Hi", channel: "portal" });
    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(clientTexts(world)).toEqual([]);
    expect(world.mailer.sentOf("done")).toHaveLength(1);
    expect(outbound(world)).toEqual([]);
  });

  it("is emailed as before, with nothing in the conversation, when nobody texted into it", async () => {
    const world = setup();
    await textIn(world); // A Pending text elsewhere in the conversation.
    const ticket = seed(world, channel);

    await reply(world, ticket.id);
    expect(clientTexts(world)).toEqual([]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
    expect(outbound(world)).toEqual([]);
  });
});
