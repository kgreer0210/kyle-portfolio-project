import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDesk, created } from "@/lib/ticketDesk/testing";

const jane = { id: "user-1", email: "jane@acme.com" };
const organization = { id: "org-1", name: "Acme", billingType: "monthly_plan" } as const;

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...organization, memberEmails: [jane.email], primaryContactEmail: null });
  return world;
}
type World = ReturnType<typeof setup>;

/** The first write commits, but its response is lost. */
function loseFirstResponse(world: World) {
  const record = world.store.recordDelivery.bind(world.store);
  vi.spyOn(world.store, "recordDelivery").mockImplementationOnce(async (input) => {
    await record(input);
    throw new Error("connection to the database lost");
  });
}

function nextDay(world: World) {
  world.clock.set(new Date(world.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString());
}
async function sweep(world: World) {
  nextDay(world);
  return world.desk.retryFailedDoneNotices();
}
const markDone = (world: World, ticketId: string) =>
  world.desk.setTicketState({ ticketId, status: "done", actorId: "admin-1" });
const statuses = (world: World) => world.store.deliveries.map((row) => row.status);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ticket desk: recording a Done notice twice", () => {
  it("still retries a failed notice whose first record lost its response", async () => {
    const world = setup();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    loseFirstResponse(world);
    world.mailer.refusing = ["portal"];
    await markDone(world, ticket.id);
    world.mailer.refusing = [];

    expect(statuses(world)).toEqual(["failed"]);
    expect(await sweep(world)).toMatchObject({ retried: 1, errors: 0 });
    expect(world.mailer.sentOf("done")).toHaveLength(1);
  });

  it("keeps one notice when the status note's ID is unknown", async () => {
    const world = setup();
    const { ticket, followUp } = created(
      await world.desk.createPortalTicket({ organization, author: jane, title: "Form broken", description: "It fails." }),
    );
    await followUp();
    world.notion.setStatusInNotion(world.store.notionTasks.get(ticket.id)!.taskId, "Done");
    loseFirstResponse(world);
    world.mailer.refusing = ["portal"];
    await world.desk.syncNotionTasks();
    world.mailer.refusing = [];

    expect(statuses(world)).toEqual(["failed"]);
    expect(await sweep(world)).toMatchObject({ retried: 1, errors: 0 });
    expect(world.mailer.sentOf("done")).toHaveLength(1);
  });

  it("keeps the newer notice when an older one's record arrives late", async () => {
    const world = setup();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    world.mailer.refusing = ["portal"];
    await markDone(world, ticket.id);
    const older = { ...world.store.deliveries[0] };
    await world.desk.recordClientReply({ ticketId: ticket.id, author: jane, body: "One more thing", channel: "portal" });
    nextDay(world);
    await markDone(world, ticket.id);
    world.mailer.refusing = [];

    const late = { ticketId: ticket.id, kind: "done", status: "failed", failure: "email", emailedAudiences: [] } as const;
    const at = world.clock.now().toISOString();
    await world.store.recordDelivery({ ...late, emailedAudiences: [], messageId: older.messageId, doneAt: older.doneAt, at });
    await world.store.recordDelivery({ ...late, emailedAudiences: [], messageId: null, doneAt: older.doneAt, at });
    expect(statuses(world)).toEqual(["cancelled", "failed"]);

    expect(await sweep(world)).toMatchObject({ retried: 1, errors: 0 });
    expect(world.mailer.sentOf("done")).toHaveLength(1);
  });
});
