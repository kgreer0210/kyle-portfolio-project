import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDesk, created, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };
const jane = { id: "user-1", email: "jane@acme.com" };

function setup(memberEmails = [jane.email], primaryContactEmail: string | null = "owner@acme.com") {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails,
    primaryContactEmail,
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}
type World = ReturnType<typeof setup>;

const portalTicket = (world: World) => world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
const textTicket = (world: World) => world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });

async function reply(world: World, ticketId: string, visibility: "public" | "internal" = "public") {
  const result = await world.desk.recordKyleReply({ ticketId, author: kyle, body: "On it", channel: "portal", visibility });
  if (result.status !== "posted") throw new Error(`expected a posted reply, got ${result.status}`);
  return result.messageId;
}
const retry = (world: World, ticketId: string, messageId: string) =>
  world.desk.retryReplyDelivery({ ticketId, messageId, author: kyle });
const delivery = (world: World, messageId: string) => world.store.deliveries.find((row) => row.messageId === messageId);
const doneNotices = (world: World) => world.store.deliveries.filter((row) => row.kind === "done");
const clientTexts = (world: World) => world.sms.sent.filter((message) => message.to !== testKylePhone);
const outbound = (world: World) => world.store.conversationFor("org-1").filter((entry) => entry.direction === "out");
const stop = (world: World) =>
  world.store.recordTextKeywordConsent({ phoneE164: janePhone, consent: false, keyword: "STOP", occurredAt: world.clock.now().toISOString() });

function nextDay(world: World) {
  world.clock.set(new Date(world.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString());
}
async function sweep(world: World) {
  nextDay(world);
  return world.desk.retryFailedDoneNotices();
}
const markDone = (world: World, ticketId: string) => world.desk.setTicketState({ ticketId, status: "done", actorId: kyle.id });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ticket desk: recording a reply's delivery", () => {
  it("records a sent reply", async () => {
    const world = setup();
    const id = await reply(world, portalTicket(world).id);
    expect(delivery(world, id)).toMatchObject({ kind: "reply", status: "sent", failure: null });
  });

  it("keeps the reply and records a failure when Resend refuses the email", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["portal", "direct"];
    const id = await reply(world, ticket.id);
    expect(world.store.messagesFor(ticket.id)).toHaveLength(1);
    expect(delivery(world, id)).toMatchObject({ status: "failed", failure: "email" });
  });

  it("records a failed recipient lookup as a failure without failing the reply", async () => {
    const world = setup();
    world.store.failClientEmailLookup = true;
    const id = await reply(world, portalTicket(world).id);
    expect(delivery(world, id)).toMatchObject({ status: "failed", failure: "recipients_lookup" });
  });

  it("records a failure, and no email fallback, when the text and the fallback email both fail", async () => {
    const world = setup();
    world.sms.failing = true;
    world.mailer.refusing = ["portal", "direct"];
    const id = await reply(world, textTicket(world).id);
    expect(delivery(world, id)).toMatchObject({ status: "failed", failure: "email" });
    expect(outbound(world)).toEqual([]);
  });

  it("records a refused text with nobody to email as a failure", async () => {
    const world = setup([], null);
    world.sms.failing = true;
    const id = await reply(world, textTicket(world).id);
    expect(delivery(world, id)).toMatchObject({ status: "failed", failure: "text" });
  });

  it("doesn't call a client with nobody to reach a failure", async () => {
    const world = setup([], null);
    const portal = await reply(world, portalTicket(world).id);
    await stop(world);
    const text = await reply(world, textTicket(world).id);
    expect(delivery(world, portal)).toMatchObject({ status: "no_recipients" });
    expect(delivery(world, text)).toMatchObject({ status: "no_recipients" });
  });

  it("records nothing for a Logged ticket, an internal note or a client's reply", async () => {
    const world = setup();
    world.mailer.refusing = ["portal", "direct"];
    const logged = world.store.seedTicket({ organizationId: "org-1", channel: "logged" });
    await reply(world, logged.id);
    await markDone(world, logged.id);
    const ticket = portalTicket(world);
    await reply(world, ticket.id, "internal");
    await world.desk.recordClientReply({ ticketId: ticket.id, author: jane, body: "Hi", channel: "portal" });
    expect(world.store.deliveries).toEqual([]);
  });

  it("still reports the reply posted when the outcome can't be recorded", async () => {
    const world = setup();
    world.store.failDeliveryRecord = true;
    await reply(world, portalTicket(world).id);
    expect(world.mailer.sentOf("reply")).toHaveLength(2);
  });
});

describe("ticket desk: trying a failed reply again", () => {
  it("sends it and records it sent", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.store.failClientEmailLookup = true;
    const id = await reply(world, ticket.id);
    world.store.failClientEmailLookup = false;

    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: [jane.email], body: "On it" }),
      expect.objectContaining({ to: ["owner@acme.com"], body: "On it" }),
    ]);
    expect(delivery(world, id)).toMatchObject({ status: "sent", failure: null });
    expect(await retry(world, ticket.id, id)).toEqual({ status: "not_retryable" });
  });

  it("sends once when tried twice at the same time", async () => {
    const world = setup([jane.email], null);
    const ticket = portalTicket(world);
    world.mailer.refusing = ["portal"];
    const id = await reply(world, ticket.id);
    world.mailer.refusing = [];

    const results = await Promise.all([retry(world, ticket.id, id), retry(world, ticket.id, id)]);
    expect(results.map((result) => result.status).sort()).toEqual(["in_flight", "sent"]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
  });

  it("skips the audience that already got it", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["direct"];
    const id = await reply(world, ticket.id);
    expect(delivery(world, id)).toMatchObject({ status: "failed", emailedAudiences: ["portal"] });

    expect(await retry(world, ticket.id, id)).toEqual({ status: "failed" });
    world.mailer.refusing = [];
    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(world.mailer.sentOf("reply").map((email) => email.audience)).toEqual(["portal", "direct"]);
  });

  it("texts a Text Ticket reply again once texting works", async () => {
    const world = setup();
    const ticket = textTicket(world);
    world.sms.failing = true;
    world.mailer.refusing = ["portal", "direct"];
    const id = await reply(world, ticket.id);
    world.sms.failing = false;

    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(clientTexts(world)).toEqual([expect.objectContaining({ to: janePhone, body: "On it" })]);
    expect(outbound(world)).toEqual([expect.objectContaining({ ticketMessageId: id, deliveryStatus: "queued" })]);
  });

  it.each(["stop", "off"] as const)("re-checks the texting guards (%s) and emails instead", async (guard) => {
    const world = setup();
    const ticket = textTicket(world);
    world.sms.failing = true;
    world.mailer.refusing = ["portal", "direct"];
    const id = await reply(world, ticket.id);
    world.sms.failing = false;
    world.mailer.refusing = [];
    if (guard === "stop") await stop(world);
    else world.store.contactPhones[0].textingEnabled = false;

    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(clientTexts(world)).toEqual([]);
    expect(outbound(world)).toEqual([expect.objectContaining({ deliveryStatus: "email_fallback" })]);
  });

  it("finishes a partly emailed fallback by email only", async () => {
    const world = setup();
    const ticket = textTicket(world);
    world.sms.failing = true;
    world.mailer.refusing = ["direct"];
    const id = await reply(world, ticket.id);
    expect(outbound(world)).toEqual([]);
    world.sms.failing = false;
    world.mailer.refusing = [];

    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(clientTexts(world)).toEqual([]);
    expect(outbound(world)).toEqual([expect.objectContaining({ deliveryStatus: "email_fallback" })]);
  });

  it("never sends for a Logged ticket", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["portal", "direct"];
    const id = await reply(world, ticket.id);
    world.mailer.refusing = [];
    world.store.tickets.get(ticket.id)!.channel = "logged";

    expect(await retry(world, ticket.id, id)).toEqual({ status: "not_retryable" });
    expect(world.mailer.sent).toEqual([]);
  });

  it("lets Kyle retry an uncertain send, and refuses messages with no record or on another Ticket", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.failing = true;
    const id = await reply(world, ticket.id);
    world.mailer.failing = false;
    expect(delivery(world, id)).toMatchObject({ status: "uncertain" });

    expect(await retry(world, portalTicket(world).id, id)).toEqual({ status: "not_found" });
    const note = await reply(world, ticket.id, "internal");
    expect(await retry(world, ticket.id, note)).toEqual({ status: "not_found" });
    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
  });
});

describe("ticket desk: retrying failed Done notices", () => {
  it("sends a failed notice once on a later sweep", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["direct"];
    await markDone(world, ticket.id);
    expect(doneNotices(world)).toEqual([expect.objectContaining({ status: "failed", emailedAudiences: ["portal"] })]);
    world.mailer.refusing = [];

    nextDay(world);
    await Promise.all([world.desk.retryFailedDoneNotices(), world.desk.retryFailedDoneNotices()]);
    await sweep(world);
    expect(world.mailer.sentOf("done").map((email) => email.audience)).toEqual(["portal", "direct"]);
    expect(doneNotices(world)).toEqual([expect.objectContaining({ status: "sent" })]);
  });

  it("retries a notice from the Notion sync after a failed lookup", async () => {
    const world = setup();
    const { ticket, followUp } = created(
      await world.desk.createPortalTicket({
        organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
        author: jane,
        title: "Contact form broken",
        description: "Submissions aren't arriving.",
      }),
    );
    await followUp();
    world.notion.setStatusInNotion(world.store.notionTasks.get(ticket.id)!.taskId, "Done");
    world.store.failClientEmailLookup = true;
    await world.desk.syncNotionTasks();
    world.store.failClientEmailLookup = false;

    // Not in the same run that just failed.
    expect(await world.desk.retryFailedDoneNotices()).toMatchObject({ retried: 0 });
    expect(await sweep(world)).toMatchObject({ retried: 1, errors: 0 });
    expect(world.mailer.sentOf("done")).toHaveLength(2);
  });

  it("gives up after three retries", async () => {
    const world = setup();
    world.mailer.refusing = ["portal", "direct"];
    await markDone(world, portalTicket(world).id);
    const runs = [];
    for (let day = 0; day < 5; day += 1) runs.push((await sweep(world)).retried);
    expect(runs).toEqual([1, 1, 1, 0, 0]);
  });

  it("drops the notice once the Ticket is reopened, even if it is Done again", async () => {
    const world = setup([jane.email], null);
    const ticket = portalTicket(world);
    world.mailer.refusing = ["portal"];
    await markDone(world, ticket.id);
    await world.desk.recordClientReply({ ticketId: ticket.id, author: jane, body: "One more thing", channel: "portal" });
    world.mailer.refusing = [];
    nextDay(world);
    await markDone(world, ticket.id);

    await sweep(world);
    expect(world.mailer.sentOf("done")).toHaveLength(1);
    expect(doneNotices(world).map((row) => row.status)).toEqual(["cancelled", "sent"]);
  });

  it("drops the notice while the Ticket is open", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["portal", "direct"];
    await markDone(world, ticket.id);
    world.mailer.refusing = [];
    await world.desk.setTicketState({ ticketId: ticket.id, status: "open", actorId: kyle.id });
    await sweep(world);
    expect(world.mailer.sentOf("done")).toEqual([]);
  });

  it("never retries a notice that may have gone out", async () => {
    const world = setup();
    world.mailer.failing = true;
    await markDone(world, portalTicket(world).id);
    world.mailer.failing = false;

    world.sms.timingOut = true;
    world.mailer.refusing = ["portal", "direct"];
    await markDone(world, textTicket(world).id);
    world.sms.timingOut = false;
    world.mailer.refusing = [];

    expect(doneNotices(world).map((row) => row.status)).toEqual(["uncertain", "uncertain"]);
    expect(await sweep(world)).toMatchObject({ retried: 0 });
    expect(world.mailer.sentOf("done")).toEqual([]);
  });

  it("stops, without emailing, when a retried text may have gone out", async () => {
    const world = setup();
    world.sms.failing = true;
    world.mailer.refusing = ["portal", "direct"];
    await markDone(world, textTicket(world).id);
    world.sms.failing = false;
    world.mailer.refusing = [];
    world.sms.timingOut = true;

    await sweep(world);
    world.sms.timingOut = false;
    await sweep(world);
    expect(clientTexts(world)).toHaveLength(1);
    expect(world.mailer.sentOf("done")).toEqual([]);
    expect(doneNotices(world)).toEqual([expect.objectContaining({ status: "uncertain" })]);
  });

  it("starts nothing after the deadline", async () => {
    const world = setup();
    world.mailer.refusing = ["portal", "direct"];
    await markDone(world, portalTicket(world).id);
    world.mailer.refusing = [];
    nextDay(world);
    expect(await world.desk.retryFailedDoneNotices({ deadline: world.clock.now().getTime() })).toMatchObject({ retried: 0 });
    expect(world.mailer.sentOf("done")).toEqual([]);
  });
});
