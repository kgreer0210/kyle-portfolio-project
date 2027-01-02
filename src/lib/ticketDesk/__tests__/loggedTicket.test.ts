import { describe, expect, it } from "vitest";
import { createTestDesk, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

const kyle = { id: "admin-1", email: testAdminEmail };
const clientEmails = ["jane@acme.com", "bob@acme.com"];
const janePhone = "+14785550101";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: clientEmails,
    notionClientPageId: "notion-client-acme",
  });
  world.store.addContactPhone({
    organizationId: "org-1",
    contactName: "Jane Doe",
    phoneE164: janePhone,
  });
  return world;
}

function loggedTicket() {
  return {
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" as const },
    loggedBy: kyle,
    title: "Contact form broken",
    sharedText: "Hey Kyle, the contact form on our site isn't sending anything.",
  };
}

/** Every message that reached anyone at the client, on any Channel. */
function clientFacing(world: ReturnType<typeof setup>) {
  const emails = world.mailer.sent.filter((email) =>
    email.to.some((address) => clientEmails.includes(address)),
  );
  // Relay alerts go to Kyle, not the client.
  return { emails, texts: world.sms.sent.filter((text) => text.to !== testKylePhone) };
}

describe("ticket desk: Logged ticket", () => {
  it("opens an Open Ticket on the Logged Channel with the shared text, and no client author", async () => {
    const world = setup();

    const { ticket } = await world.desk.createLoggedTicket(loggedTicket());

    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      status: "open",
      channel: "logged",
      organizationId: "org-1",
      createdBy: null,
      title: "Contact form broken",
      description: "Hey Kyle, the contact form on our site isn't sending anything.",
      lastActivityAt: world.clock.now().toISOString(),
    });
  });

  it("is triaged and gets a saved Notion task like any Ticket, but sends nothing", async () => {
    const world = setup();

    const { ticket, followUp } = await world.desk.createLoggedTicket(loggedTicket());
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "high",
      category: "website",
      aiTriagedAt: world.clock.now().toISOString(),
    });
    expect(world.store.messagesFor(ticket.id)).toMatchObject([
      { visibility: "internal", isSystem: true, channel: "logged" },
    ]);
    expect([...world.notion.tasks.values()]).toEqual([
      {
        ticketId: ticket.id,
        title: "Contact form broken",
        status: "To do",
        clientPageId: "notion-client-acme",
        triageSummary: "Client needs the contact form fixed.",
      },
    ]);
    // The task ID is saved, so Done in Notion can finish the Ticket.
    const [taskId] = world.notion.tasks.keys();
    expect(world.store.notionTasks.get(ticket.id)).toEqual({
      ticketId: ticket.id,
      taskId,
      status: "To do",
      resetPending: null,
      revision: 0,
    });
    // Kyle logged it himself: no client message and no alert to Kyle either.
    expect(world.mailer.sent).toEqual([]);
    expect(world.sms.sent).toEqual([]);
  });

  it("becomes Done without a Done notice to the client", async () => {
    const world = setup();
    const { ticket } = await world.desk.createLoggedTicket(loggedTicket());

    const result = await world.desk.setTicketState({
      ticketId: ticket.id,
      status: "done",
      actorId: kyle.id,
    });

    expect(result.status).toBe("changed");
    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      status: "done",
      doneAt: world.clock.now().toISOString(),
    });
    expect(clientFacing(world)).toEqual({ emails: [], texts: [] });
  });

  it("becomes Done from Notion without any client message", async () => {
    const world = setup();
    const { ticket, followUp } = await world.desk.createLoggedTicket(loggedTicket());
    await followUp();
    const task = world.notion.taskFor(ticket.id);
    if (!task) throw new Error("expected a Notion task");

    world.notion.setStatusInNotion(task.taskId, "Done");
    const result = await world.desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 1, errors: 0 });
    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      status: "done",
      doneAt: world.clock.now().toISOString(),
    });
    expect(world.store.notionTasks.get(ticket.id)?.status).toBe("Done");
    expect(clientFacing(world)).toEqual({ emails: [], texts: [] });
  });

  it("never texts the client Kyle's reply, even after Kyle adds a client text to it", async () => {
    const world = setup();
    const { ticket } = await world.desk.createLoggedTicket(loggedTicket());

    const received = await world.desk.receiveClientText({
      from: janePhone,
      body: "Any update?",
      providerMessageId: "SMlogged1",
      mediaCount: 0,
    });
    expect(received).toMatchObject({ status: "pending" });
    const pendingGroupId = world.store.conversationFor(ticket.organizationId)[0].pendingGroupId!;
    expect(
      await world.desk.attachPendingTexts({ organizationId: ticket.organizationId, pendingGroupId, ticketId: ticket.id }),
    ).toMatchObject({ status: "attached" });

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it.",
      visibility: "public",
      channel: "portal",
    });

    expect(clientFacing(world)).toEqual({ emails: [], texts: [] });
  });

  it("delivers neither Kyle's public replies nor client portal replies to the client", async () => {
    const world = setup();
    const { ticket } = await world.desk.createLoggedTicket(loggedTicket());

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "Fixed it, try now.",
      visibility: "public",
      channel: "portal",
    });
    await world.desk.recordClientReply({
      ticketId: ticket.id,
      author: { id: "user-1", email: "jane@acme.com" },
      body: "Thanks!",
      channel: "portal",
    });

    // Both replies are on the Ticket, so the client's portal history is complete.
    expect(world.store.messagesFor(ticket.id).map((message) => message.body)).toEqual([
      "Fixed it, try now.",
      "Thanks!",
    ]);
    expect(clientFacing(world)).toEqual({ emails: [], texts: [] });
  });

  it("keeps the Ticket when triage and Notion both fail", async () => {
    const world = setup();
    world.triage.next = new Error("model down");
    world.notion.failing = true;

    const { ticket, followUp } = await world.desk.createLoggedTicket(loggedTicket());
    await expect(followUp()).resolves.toBeUndefined();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({ status: "open", channel: "logged" });
    expect(world.notion.tasks.size).toBe(0);
  });
});
