import { afterEach, describe, expect, it, vi } from "vitest";
import { TEXT_ACKNOWLEDGEMENT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail, testKylePhone, created } from "@/lib/ticketDesk/testing";

const client = { id: "user-1", email: "jane@acme.com" };
const kyle = { id: "admin-1", email: testAdminEmail };
const janePhone = "+14785550101";
const strangerPhone = "+14785550999";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email],
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

function text(body: string, providerMessageId: string, from = janePhone) {
  return { from, body, providerMessageId, mediaCount: 0 };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: an interrupted text intake leaves nothing for the replay to skip", () => {
  it("opens the Text Ticket on the replay, linked so replies are texted back", async () => {
    const world = setup();
    world.store.interruptNextIntake = true;

    await expect(world.desk.receiveClientText(text("The form is broken", "SMopen"))).rejects.toThrow();
    expect(world.store.inboundTexts).toEqual([]);
    expect(world.store.tickets.size).toBe(0);
    expect(world.sms.sent).toEqual([]);

    const replay = await world.desk.receiveClientText(text("The form is broken", "SMopen"));
    if (replay.status !== "opened") throw new Error(`expected a new Ticket, got ${replay.status}`);
    expect(world.store.tickets.size).toBe(1);
    expect(world.sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
    expect(await world.store.findTextNumberForTicket(replay.ticket.id)).toBe(janePhone);

    // A second delivery after the commit is a duplicate, and opens nothing.
    expect(await world.desk.receiveClientText(text("The form is broken", "SMopen"))).toEqual({
      status: "duplicate",
    });
    expect(world.store.tickets.size).toBe(1);
  });

  it("records a STOP on the replay", async () => {
    const world = setup();
    world.store.interruptNextIntake = true;

    await expect(world.desk.receiveClientText(text("STOP", "SMstop"))).rejects.toThrow();
    expect(world.store.smsConsents).toEqual([]);
    expect(world.store.inboundTexts).toEqual([]);

    expect(await world.desk.receiveClientText(text("STOP", "SMstop"))).toEqual({
      status: "carrier_keyword",
      keyword: "stop",
    });
    expect(await world.desk.receiveClientText(text("STOP", "SMstop"))).toEqual({ status: "duplicate" });
    expect(world.store.smsConsents).toEqual([
      expect.objectContaining({ phoneE164: janePhone, consent: false, keyword: "STOP" }),
    ]);
    expect(await world.store.isTextOptedOut(janePhone)).toBe(true);
  });

  it("records an Unmatched text, and alerts Kyle, on the replay", async () => {
    const world = setup();
    world.store.interruptNextIntake = true;

    await expect(world.desk.receiveClientText(text("hi, this is Bob", "SMun", strangerPhone))).rejects.toThrow();
    expect(world.store.unmatchedTexts).toEqual([]);
    expect(world.store.inboundTexts).toEqual([]);

    const replay = await world.desk.receiveClientText(text("hi, this is Bob", "SMun", strangerPhone));
    expect(replay).toMatchObject({ status: "unmatched" });
    expect(await world.desk.receiveClientText(text("hi, this is Bob", "SMun", strangerPhone))).toEqual({
      status: "duplicate",
    });
    expect(world.store.unmatchedTexts).toHaveLength(1);
    expect(world.sms.sent.filter((m) => m.to === testKylePhone)).toHaveLength(1);
  });
});

describe("ticket desk: a failed text recipient lookup falls back to email", () => {
  it("emails Kyle's reply and the Done notice when the number lookup throws", async () => {
    const world = setup();
    const opened = await world.desk.receiveClientText(text("The form is broken", "SMopen"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    world.sms.sent.length = 0;
    world.store.findTextNumberForTicket = async () => {
      throw new Error("database went away");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await world.desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });
    await world.desk.setTicketState({ ticketId: opened.ticket.id, status: "done", actorId: kyle.id });

    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: [client.email], body: "On it." }),
    ]);
    expect(world.mailer.sentOf("done")).toEqual([expect.objectContaining({ to: [client.email] })]);
    expect(JSON.stringify(error.mock.calls)).not.toContain(janePhone);
  });

  it("emails when the ownership lookup throws", async () => {
    const world = setup();
    const opened = await world.desk.receiveClientText(text("The form is broken", "SMopen"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    world.sms.sent.length = 0;
    world.store.findContactByPhone = async () => {
      throw new Error("database went away");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});

    await world.desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
  });
});

describe("ticket desk: a client reply racing the Notion sync's Done", () => {
  async function ticketWithTask() {
    const world = setup();
    const { ticket, followUp } = created(await world.desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      author: client,
      title: "Contact form broken",
      description: "Submissions aren't arriving.",
    }));
    await followUp();
    const task = world.notion.taskFor(ticket.id);
    if (!task) throw new Error("expected a Notion task");
    return { ...world, ticket, taskId: task.taskId };
  }

  it("reopens the Ticket and its task when the Done commits between the read and the write", async () => {
    const { desk, store, notion, ticket, taskId } = await ticketWithTask();
    const getTicket = store.getTicket.bind(store);
    // The reply reads the Ticket while it is Open; the sync then commits Done.
    store.getTicket = async (id) => {
      const read = await getTicket(id);
      store.getTicket = getTicket;
      notion.setStatusInNotion(taskId, "Done");
      await desk.syncNotionTasks();
      expect(store.tickets.get(ticket.id)?.status).toBe("done");
      return read;
    };

    const result = await desk.recordClientReply({
      ticketId: ticket.id,
      author: client,
      body: "It broke again.",
      channel: "portal",
    });

    expect(result.status).toBe("posted");
    expect(store.tickets.get(ticket.id)).toMatchObject({ status: "open", doneAt: null });
    expect(notion.tasks.get(taskId)?.status).toBe("To do");

    // The next sync leaves the reopened Ticket open.
    await desk.syncNotionTasks();
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(store.notionTasks.get(ticket.id)?.status).toBe("To do");
  });

  it("leaves the Ticket open when the reply commits before the sync's Done", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Done");
    const list = store.listNotionTasksForUnfinishedTickets.bind(store);
    store.listNotionTasksForUnfinishedTickets = async () => {
      const tasks = await list();
      await desk.recordClientReply({
        ticketId: ticket.id,
        author: client,
        body: "One more thing",
        channel: "portal",
      });
      return tasks;
    };

    await desk.syncNotionTasks();

    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(mailer.sentOf("done")).toEqual([]);
  });
});
