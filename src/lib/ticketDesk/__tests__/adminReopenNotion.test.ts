import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDesk, created } from "@/lib/ticketDesk/testing";

const client = { id: "user-1", email: "jane@acme.com" };

afterEach(() => {
  vi.restoreAllMocks();
});

async function ticketWithTask() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email],
  });
  const { ticket, followUp } = created(
    await world.desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      author: client,
      title: "Contact form broken",
      description: "Submissions aren't arriving.",
    }),
  );
  await followUp();
  const task = world.notion.taskFor(ticket.id);
  if (!task) throw new Error("expected a Notion task");
  const { taskId } = task;
  return {
    ...world,
    ticket,
    taskId,
    setState: (status: string) => world.desk.setTicketState({ ticketId: ticket.id, status, actorId: "admin-1" }),
    state: () => world.store.tickets.get(ticket.id)?.status,
    inNotion: () => world.notion.tasks.get(taskId)?.status,
    stored: () => world.store.notionTasks.get(ticket.id),
    notices: () => world.mailer.sentOf("done").length,
  };
}

/** Kyle set the Ticket to Done in the admin and the task to Done in Notion. */
async function doneInAdminAndNotion() {
  const world = await ticketWithTask();
  await world.setState("done");
  world.notion.setStatusInNotion(world.taskId, "Done");
  expect(world.stored()?.status).toBe("To do");
  return world;
}

/** The Notion sync set the Ticket to Done. */
async function doneBySync() {
  const world = await ticketWithTask();
  world.notion.setStatusInNotion(world.taskId, "Done");
  await world.desk.syncNotionTasks();
  expect(world.stored()?.status).toBe("Done");
  return world;
}

describe.each(["open", "waiting_on_client"])("ticket desk: Kyle reopens a Done Ticket to %s", (reopened) => {
  it("keeps a Ticket he set to Done in the admin reopened through the next sync", async () => {
    const world = await doneInAdminAndNotion();

    expect(await world.setState(reopened)).toEqual({ status: "changed", from: "done", to: reopened });
    const result = await world.desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 0, errors: 0 });
    expect(world.state()).toBe(reopened);
    expect(world.inNotion()).toBe("To do");
    expect(world.notices()).toBe(1);
  });

  it("leaves the reset pending when Notion fails, so the next sync resets the task", async () => {
    const world = await doneInAdminAndNotion();
    vi.spyOn(console, "error").mockImplementation(() => {});

    world.notion.failing = true;
    expect(await world.setState(reopened)).toMatchObject({ status: "changed" });
    world.notion.failing = false;
    expect(world.stored()?.resetPending).not.toBeNull();

    const result = await world.desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 0, reopened: 1, errors: 0 });
    expect(world.state()).toBe(reopened);
    expect(world.inNotion()).toBe("To do");
    expect(world.stored()).toMatchObject({ status: "To do", resetPending: null });
    expect(world.notices()).toBe(1);
  });

  it("marks the reset pending with the reopen, before any later step", async () => {
    const world = await doneInAdminAndNotion();
    const addMessage = world.store.addMessage.bind(world.store);
    let pending: string | null | undefined;
    world.store.addMessage = async (message) => {
      pending = world.stored()?.resetPending;
      await world.desk.syncNotionTasks();
      return addMessage(message);
    };

    await world.setState(reopened);

    expect(pending).toEqual(expect.any(String));
    expect(world.state()).toBe(reopened);
    expect(world.inNotion()).toBe("To do");
    expect(world.notices()).toBe(1);
  });

  it("honors a new Done in Notion after reopening a Ticket the sync set to Done", async () => {
    const world = await doneBySync();

    await world.setState(reopened);
    expect(world.inNotion()).toBe("To do");
    expect(world.stored()).toMatchObject({ status: "To do", resetPending: null });

    // Kyle finishes the work again before the next daily run.
    world.notion.setStatusInNotion(world.taskId, "Done");
    const result = await world.desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 1, reopened: 0, errors: 0 });
    expect(world.state()).toBe("done");
    expect(world.inNotion()).toBe("Done");
    expect(world.stored()).toMatchObject({ status: "Done", resetPending: null });
    expect(world.notices()).toBe(2);
  });

  it("doesn't reset again when the same reopen is repeated", async () => {
    const world = await doneBySync();
    await world.setState(reopened);
    world.notion.setStatusInNotion(world.taskId, "Done");

    expect(await world.setState(reopened)).toEqual({ status: "unchanged" });

    expect(world.inNotion()).toBe("Done");
    expect(world.stored()?.resetPending).toBeNull();
    expect(await world.desk.syncNotionTasks()).toMatchObject({ done: 1 });
  });

  it("marks nothing when the reopen loses a race", async () => {
    const world = await doneInAdminAndNotion();
    const update = world.store.updateTicket.bind(world.store);
    world.store.updateTicket = async (id, patch, options) => {
      await update(id, { lastActivityAt: "2027-01-02T12:00:00.000Z" });
      return update(id, patch, options);
    };

    expect(await world.setState(reopened)).toEqual({ status: "conflict" });

    expect(world.state()).toBe("done");
    expect(world.inNotion()).toBe("Done");
    expect(world.stored()?.resetPending).toBeNull();
  });

  it("waits for a live reset claim and has its holder reset once more", async () => {
    const world = await doneInAdminAndNotion();
    const setStatus = world.notion.setTaskStatus.bind(world.notion);
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    world.notion.setTaskStatus = async (id, status) => {
      calls += 1;
      if (calls === 1) {
        entered();
        await gate;
      }
      return setStatus(id, status);
    };

    const first = world.desk.recordClientReply({
      ticketId: world.ticket.id,
      author: client,
      body: "It broke again.",
      channel: "portal",
    });
    await paused;
    await world.setState("done");
    await world.setState(reopened);
    expect(calls).toBe(1);

    release();
    await first;
    expect(calls).toBe(2);
    expect(world.inNotion()).toBe("To do");
    expect(world.stored()).toMatchObject({ status: "To do", resetPending: null });
  });

  it("reopens a Ticket that has no Notion task", async () => {
    const world = await ticketWithTask();
    const bare = world.store.seedTicket({ organizationId: "org-1", status: "done" });

    const result = await world.desk.setTicketState({ ticketId: bare.id, status: reopened, actorId: "admin-1" });

    expect(result).toMatchObject({ status: "changed", to: reopened });
    expect(world.store.notionTasks.has(bare.id)).toBe(false);
  });
});

describe("ticket desk: state changes that are not a reopen", () => {
  it.each(["open", "waiting_on_client"])("the sync's own Done from %s marks no reset", async (from) => {
    const world = await ticketWithTask();
    await world.setState(from);
    world.notion.setStatusInNotion(world.taskId, "Done");

    expect(await world.desk.syncNotionTasks()).toMatchObject({ done: 1, reopened: 0, errors: 0 });
    expect(world.stored()).toMatchObject({ status: "Done", resetPending: null });
    const after = world.stored();

    expect(await world.desk.syncNotionTasks()).toMatchObject({ done: 0, reopened: 0, errors: 0 });
    expect(world.state()).toBe("done");
    expect(world.inNotion()).toBe("Done");
    expect(world.stored()).toEqual(after);
    expect(world.notices()).toBe(1);
  });

  it("the sync's own reset leaves nothing pending", async () => {
    const world = await doneBySync();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.notion.failing = true;
    await world.setState("open");
    world.notion.failing = false;

    expect(await world.desk.syncNotionTasks()).toMatchObject({ reopened: 1, errors: 0 });
    expect(world.stored()).toMatchObject({ status: "To do", resetPending: null });
    expect(await world.desk.syncNotionTasks()).toMatchObject({ done: 0, reopened: 0, errors: 0 });
  });

  it("moving between Open and Waiting on client, or to Done, leaves the task alone", async () => {
    const world = await ticketWithTask();
    world.notion.setStatusInNotion(world.taskId, "Doing");
    const before = world.stored();

    await world.setState("waiting_on_client");
    await world.setState("open");
    await world.setState("done");

    expect(world.inNotion()).toBe("Doing");
    expect(world.stored()).toEqual(before);
  });
});
