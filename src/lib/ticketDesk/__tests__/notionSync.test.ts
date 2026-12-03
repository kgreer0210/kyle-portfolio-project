import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDesk, created } from "@/lib/ticketDesk/testing";

const client = { id: "user-1", email: "jane@acme.com" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email],
    notionClientPageId: "notion-client-acme",
  });
  return world;
}

function portalTicket() {
  return {
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" as const },
    author: client,
    title: "Contact form broken",
    description: "Submissions aren't arriving.",
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: Notion task for a new Ticket", () => {
  it("creates one To do task linked to the client's Notion Client, with the triage summary", async () => {
    const { desk, store, notion } = setup();

    const { ticket, followUp } = created(await desk.createPortalTicket(portalTicket()));
    await followUp();

    expect([...notion.tasks.values()]).toEqual([
      {
        ticketId: ticket.id,
        title: "Contact form broken",
        status: "To do",
        clientPageId: "notion-client-acme",
        triageSummary: "Client needs the contact form fixed.",
      },
    ]);
    const [taskId] = notion.tasks.keys();
    expect(store.notionTasks.get(ticket.id)).toEqual({
      ticketId: ticket.id,
      taskId,
      status: "To do",
      resetPending: null,
      revision: 0,
    });
  });
});

describe("ticket desk: Notion task failures", () => {
  it("still creates the Ticket and alerts Kyle when Notion errors, logging no content", async () => {
    const { desk, store, notion } = setup();
    notion.failing = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const { ticket, followUp } = created(await desk.createPortalTicket(portalTicket()));
    await followUp();

    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(store.relayAlerts).toHaveLength(1);
    expect(store.notionTasks.size).toBe(0);
    expect(errors).toHaveBeenCalled();
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain("Contact form broken");
    expect(logged).not.toContain("Submissions");
    expect(logged).not.toContain("Notion is down");
  });

  it("never creates a second task for the same Ticket", async () => {
    const { desk, notion } = setup();

    const { followUp } = created(await desk.createPortalTicket(portalTicket()));
    await followUp();
    await followUp();

    expect(notion.tasks.size).toBe(1);
  });

  it("creates the task without a Client relation when the client has no Notion link", async () => {
    const { desk, store, notion } = setup();
    store.addOrganization({ id: "org-1", name: "Acme", memberEmails: [client.email] });

    const { ticket, followUp } = created(await desk.createPortalTicket(portalTicket()));
    await followUp();

    expect(notion.taskFor(ticket.id)).toMatchObject({ clientPageId: null, status: "To do" });
  });
});

async function ticketWithTask() {
  const world = setup();
  const { ticket, followUp } = created(await world.desk.createPortalTicket(portalTicket()));
  await followUp();
  const task = world.notion.taskFor(ticket.id);
  if (!task) throw new Error("expected a Notion task");
  return { ...world, ticket, taskId: task.taskId };
}

describe("ticket desk: Done in Notion", () => {
  it("sets the Ticket to Done and sends the client one Done notice", async () => {
    const { desk, store, notion, mailer, clock, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Done");

    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 1, errors: 0 });
    expect(store.tickets.get(ticket.id)).toMatchObject({
      status: "done",
      doneAt: clock.now().toISOString(),
    });
    const notices = mailer.sentOf("done");
    expect(notices).toHaveLength(1);
    expect(notices[0].to).toEqual([client.email]);
    expect(store.messagesFor(ticket.id).at(-1)).toMatchObject({
      visibility: "public",
      isSystem: true,
      authorId: null,
      body: "Status changed from Open to Done.",
    });
  });

  it("leaves a Ticket alone if it changed after the sync read it", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Done");
    // Between the sync's read and its Done, Kyle marks it Done and the
    // client's reply reopens it (which also sets the task back to To do).
    const list = store.listNotionTasksForUnfinishedTickets.bind(store);
    store.listNotionTasksForUnfinishedTickets = async () => {
      const tasks = await list();
      await desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: "admin-1" });
      await desk.recordClientReply({
        ticketId: ticket.id,
        author: client,
        body: "Actually, one more thing",
        channel: "portal",
      });
      return tasks;
    };

    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 0, errors: 0 });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    // Only Kyle's own Done sent a notice; the stale Notion Done sent none.
    expect(mailer.sentOf("done")).toHaveLength(1);
    expect(store.notionTasks.get(ticket.id)?.status).toBe("To do");
  });

  it("keeps a client's reopen that lands after the Done but before the notice goes out", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Done");
    // The Done commits; while its notice is being sent, the client replies.
    const sendMail = mailer.send.bind(mailer);
    let replied = false;
    mailer.send = async (email) => {
      if (email.kind === "done" && !replied) {
        replied = true;
        await desk.recordClientReply({
          ticketId: ticket.id,
          author: client,
          body: "Actually, one more thing",
          channel: "portal",
        });
      }
      await sendMail(email);
    };

    const result = await desk.syncNotionTasks();

    expect(replied).toBe(true);
    expect(result).toMatchObject({ done: 1, errors: 0 });
    expect(mailer.sentOf("done")).toHaveLength(1);
    // The reopen stands, in the desk and in Notion.
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(store.notionTasks.get(ticket.id)?.status).toBe("To do");
    expect(notion.tasks.get(taskId)?.status).toBe("To do");

    // The next run leaves the reopened Ticket alone...
    await desk.syncNotionTasks();
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(notion.tasks.get(taskId)?.status).toBe("To do");

    // ...and Kyle's real completion later finishes it, not reset to To do.
    notion.setStatusInNotion(taskId, "Done");
    const later = await desk.syncNotionTasks();
    expect(later).toMatchObject({ done: 1, reopened: 0 });
    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(notion.tasks.get(taskId)?.status).toBe("Done");
    expect(mailer.sentOf("done")).toHaveLength(2);
  });

  it("records the task as Done in the same write as the Ticket's Done", async () => {
    const { desk, store, notion, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Done");
    // Every step after the Done fails: the marker is already written.
    store.listClientEmails = async () => {
      throw new Error("database went away");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});

    await desk.syncNotionTasks();

    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(store.notionTasks.get(ticket.id)?.status).toBe("Done");
  });

  it("does nothing while the task isn't Done", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Doing");

    await desk.syncNotionTasks();

    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(mailer.sentOf("done")).toEqual([]);
  });

  it("sends no second notice for a repeated Done signal", async () => {
    const { desk, notion, mailer, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Done");

    await desk.syncNotionTasks();
    await desk.syncNotionTasks();

    expect(mailer.sentOf("done")).toHaveLength(1);
  });

  it("sends no second notice when Kyle already set the Ticket to Done", async () => {
    const { desk, notion, mailer, ticket, taskId } = await ticketWithTask();
    await desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: "admin-1" });
    notion.setStatusInNotion(taskId, "Done");

    await desk.syncNotionTasks();

    expect(mailer.sentOf("done")).toHaveLength(1);
  });

  it("keeps checking other tasks when Notion errors, and logs no content", async () => {
    const { desk, store, notion, mailer, ticket } = await ticketWithTask();
    notion.failing = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 0, errors: 1 });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(mailer.sentOf("done")).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("Contact form broken");
  });
});

async function doneTicketWithTask() {
  const world = await ticketWithTask();
  world.notion.setStatusInNotion(world.taskId, "Done");
  await world.desk.syncNotionTasks();
  return world;
}

function clientReply(ticketId: string) {
  return { ticketId, author: client, body: "It broke again.", channel: "portal" as const };
}

describe("ticket desk: client message on a Done Ticket", () => {
  it("reopens the Ticket and sets the Notion task back to To do", async () => {
    const { desk, store, notion, ticket, taskId } = await doneTicketWithTask();

    await desk.recordClientReply(clientReply(ticket.id));

    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
  });

  it("leaves the task alone for a message on an Open Ticket", async () => {
    const { desk, notion, ticket, taskId } = await ticketWithTask();
    notion.setStatusInNotion(taskId, "Doing");

    await desk.recordClientReply(clientReply(ticket.id));

    expect(notion.tasks.get(taskId)?.status).toBe("Doing");
  });

  it("lets a later Done in Notion finish the reopened Ticket again", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await doneTicketWithTask();
    await desk.recordClientReply(clientReply(ticket.id));

    notion.setStatusInNotion(taskId, "Done");
    await desk.syncNotionTasks();

    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(mailer.sentOf("done")).toHaveLength(2);
  });

  it("still reopens when Notion errors, and a late Done signal sends no second notice", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await doneTicketWithTask();
    vi.spyOn(console, "error").mockImplementation(() => {});

    notion.failing = true;
    const reply = await desk.recordClientReply(clientReply(ticket.id));
    expect(reply.status).toBe("posted");
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(notion.tasks.get(taskId)?.status).toBe("Done");

    // Notion is back; the task still says Done from before the reopen.
    notion.failing = false;
    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 0, reopened: 1 });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(mailer.sentOf("done")).toHaveLength(1);
  });

  it("after a failed reopen of a Ticket Kyle closed in the admin, a later Done still finishes it", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await ticketWithTask();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: "admin-1" });

    notion.failing = true;
    await desk.recordClientReply(clientReply(ticket.id));
    notion.failing = false;
    await desk.syncNotionTasks(); // task is To do: nothing to retry
    notion.setStatusInNotion(taskId, "Done");
    await desk.syncNotionTasks();

    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(mailer.sentOf("done")).toHaveLength(2);
  });
});

/**
 * Kyle closed the Ticket in the admin, so the desk's task marker is still
 * To do, and he also ticked the task Done in Notion.
 */
async function closedInAdminAndNotion() {
  const world = await ticketWithTask();
  await world.desk.setTicketState({ ticketId: world.ticket.id, status: "done", actorId: "admin-1" });
  world.notion.setStatusInNotion(world.taskId, "Done");
  expect(world.store.notionTasks.get(world.ticket.id)?.status).toBe("To do");
  return world;
}

describe("ticket desk: a Notion sync between a client's reopen and its Notion reset", () => {
  it("doesn't close a reopened Ticket again while its reply's attachments upload", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await closedInAdminAndNotion();
    // The sync runs after the reply commits, before the follow-up resets Notion.
    const attach = store.attachFiles.bind(store);
    let synced = false;
    store.attachFiles = async (input) => {
      expect(store.notionTasks.get(ticket.id)?.resetPending).not.toBeNull();
      await desk.syncNotionTasks();
      synced = true;
      await attach(input);
    };

    const reply = await desk.recordClientReply({
      ...clientReply(ticket.id),
      files: [new File(["x"], "shot.png", { type: "image/png" })],
    });

    expect(synced).toBe(true);
    expect(reply).toMatchObject({ status: "posted", attachmentsFailed: false });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    // Only Kyle's own Done sent a notice.
    expect(mailer.sentOf("done")).toHaveLength(1);
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "To do", resetPending: null });

    // Kyle's real completion later still finishes it.
    notion.setStatusInNotion(taskId, "Done");
    await desk.syncNotionTasks();
    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(mailer.sentOf("done")).toHaveLength(2);
  });

  it("doesn't close a Ticket a client text reopened before its Notion reset", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await closedInAdminAndNotion();
    const janePhone = "+14785550101";
    store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
    // A text joins the Ticket (Kyle's Done was just now).
    const append = store.appendClientText.bind(store);
    store.appendClientText = async (input) => {
      const appended = await append(input);
      await desk.syncNotionTasks();
      return appended;
    };

    const joined = await desk.receiveClientText({
      from: janePhone,
      body: "It's still broken",
      providerMessageId: "SMgap1",
      mediaCount: 0,
    });

    expect(joined).toMatchObject({ status: "joined", ticket: { id: ticket.id } });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(mailer.sentOf("done")).toHaveLength(1);
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(ticket.id)?.resetPending).toBeNull();
  });

  it("keeps the reset pending when Notion fails, and the next sync resets instead of closing", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await closedInAdminAndNotion();
    vi.spyOn(console, "error").mockImplementation(() => {});

    notion.failing = true;
    await desk.recordClientReply(clientReply(ticket.id));
    notion.failing = false;

    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(store.notionTasks.get(ticket.id)?.resetPending).not.toBeNull();

    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ done: 0, reopened: 1 });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
    expect(mailer.sentOf("done")).toHaveLength(1);
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(ticket.id)?.resetPending).toBeNull();
  });

  it("never clears a newer reopen's pending reset", async () => {
    const { desk, store, ticket } = await closedInAdminAndNotion();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.recordClientReply(clientReply(ticket.id));
    const stale = "reset-stale";

    // Another reopen marks a new reset while an older reset finishes.
    store.notionTasks.set(ticket.id, { ...store.notionTasks.get(ticket.id)!, resetPending: "reset-newer" });

    expect(await store.finishNotionTaskReset(ticket.id, stale)).toBe("stale");
    expect(store.notionTasks.get(ticket.id)?.resetPending).toBe("reset-newer");
    expect(await store.finishNotionTaskReset(ticket.id, "reset-newer")).toBe("finished");
    expect(store.notionTasks.get(ticket.id)?.resetPending).toBeNull();
  });
});

describe("ticket desk: Notion tasks for Text Tickets", () => {
  const janePhone = "+14785550101";

  function textSetup() {
    const world = setup();
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
    return world;
  }

  let sid = 0;
  function text(body: string) {
    sid += 1;
    return { from: janePhone, body, providerMessageId: `SMnotion${sid}`, mediaCount: 0 };
  }

  it("creates one To do task for a Ticket opened by text", async () => {
    const { desk, store, notion } = textSetup();

    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    await opened.followUp();

    expect([...notion.tasks.values()]).toEqual([
      {
        ticketId: opened.ticket.id,
        title: "The contact form is broken again",
        status: "To do",
        clientPageId: "notion-client-acme",
        triageSummary: "Client needs the contact form fixed.",
      },
    ]);
    expect(store.notionTasks.get(opened.ticket.id)?.status).toBe("To do");
  });

  it("sets the task back to To do when a client text reopens a Done Ticket", async () => {
    const { desk, store, notion } = textSetup();
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    await opened.followUp();
    const taskId = notion.taskFor(opened.ticket.id)!.taskId;
    notion.setStatusInNotion(taskId, "Done");
    await desk.syncNotionTasks();
    expect(store.tickets.get(opened.ticket.id)?.status).toBe("done");

    const joined = await desk.receiveClientText(text("It's still broken"));

    expect(joined).toMatchObject({ status: "joined", ticket: { id: opened.ticket.id } });
    expect(store.tickets.get(opened.ticket.id)?.status).toBe("open");
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(opened.ticket.id)?.status).toBe("To do");
  });
});

describe("ticket desk: only the current reset token's holder resets Notion", () => {
  it("a reopen's follow-up with a stale read never overwrites Kyle's fresh Done", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await closedInAdminAndNotion();
    // The follow-up reads the reopen's marker, then stalls before its Notion
    // call. Meanwhile the sync does the reset, Kyle finishes the work again
    // in Notion, and the next sync closes the Ticket.
    const read = store.getTicketNotionTask.bind(store);
    let stalled = false;
    store.getTicketNotionTask = async (ticketId) => {
      const task = await read(ticketId);
      if (!stalled && task?.resetPending) {
        stalled = true;
        await desk.syncNotionTasks();
        notion.setStatusInNotion(taskId, "Done");
        await desk.syncNotionTasks();
      }
      return task;
    };

    await desk.recordClientReply(clientReply(ticket.id));

    expect(stalled).toBe(true);
    // The stale follow-up didn't set the task back to To do.
    expect(notion.tasks.get(taskId)?.status).toBe("Done");
    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "Done", resetPending: null });
    // Kyle's admin Done and his fresh Notion Done: one notice each.
    expect(mailer.sentOf("done")).toHaveLength(2);
  });

  it("a sync with a stale read never overwrites Kyle's fresh Done", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await closedInAdminAndNotion();
    // The reopen's own reset fails, so the marker stays pending.
    notion.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.recordClientReply(clientReply(ticket.id));
    notion.failing = false;
    expect(store.notionTasks.get(ticket.id)?.resetPending).not.toBeNull();

    // Sync A reads the task and its old Done, then stalls; sync B resets
    // it, Kyle finishes the work again, and sync C closes the Ticket.
    const getStatus = notion.getTaskStatus.bind(notion);
    let stalled = false;
    notion.getTaskStatus = async (id) => {
      const status = await getStatus(id);
      if (!stalled) {
        stalled = true;
        await desk.syncNotionTasks();
        notion.setStatusInNotion(taskId, "Done");
        await desk.syncNotionTasks();
      }
      return status;
    };

    const resultA = await desk.syncNotionTasks();

    expect(stalled).toBe(true);
    expect(resultA).toMatchObject({ reopened: 0, errors: 0 });
    expect(notion.tasks.get(taskId)?.status).toBe("Done");
    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(mailer.sentOf("done")).toHaveLength(2);
  });

  it("waits out a live claim, and takes over one whose holder died", async () => {
    const { desk, store, notion, ticket, taskId } = await closedInAdminAndNotion();
    notion.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.recordClientReply(clientReply(ticket.id));
    notion.failing = false;
    // Another request claims the reset and dies before calling Notion.
    const pending = store.notionTasks.get(ticket.id)?.resetPending ?? null;
    const revision = store.notionTasks.get(ticket.id)?.revision ?? 0;
    expect(await store.claimNotionTaskReset(ticket.id, pending, revision)).not.toBeNull();

    await desk.syncNotionTasks();
    // Still held: no reset, and the Ticket isn't closed from the old Done.
    expect(notion.tasks.get(taskId)?.status).toBe("Done");
    expect(store.tickets.get(ticket.id)?.status).toBe("open");

    store.expireNotionResetClaims();
    const result = await desk.syncNotionTasks();
    expect(result).toMatchObject({ reopened: 1 });
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "To do", resetPending: null });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
  });
});

describe("ticket desk: a Notion reset is fenced on the task revision it read", () => {
  it("a poll that stalls after reading a Done marker never resets after another reset and a fresh Done", async () => {
    const { desk, store, notion, ticket, taskId } = await doneTicketWithTask();
    // Kyle reopens in the admin: the marker still says Done, so a sync resets the task.
    await desk.setTicketState({ ticketId: ticket.id, status: "open", actorId: "admin-1" });
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "Done", resetPending: null });

    // Poll A reads the task (Done marker, no pending reset), then stalls on
    // Notion. Meanwhile poll B resets the task, Kyle finishes the work again
    // in Notion, poll C records that Done, and Kyle reopens in the admin.
    const getStatus = notion.getTaskStatus.bind(notion);
    let stalled = false;
    notion.getTaskStatus = async (id) => {
      const status = await getStatus(id);
      if (!stalled) {
        stalled = true;
        notion.getTaskStatus = getStatus;
        await desk.syncNotionTasks();
        expect(notion.tasks.get(taskId)?.status).toBe("To do");
        notion.setStatusInNotion(taskId, "Done");
        await desk.syncNotionTasks();
        expect(store.tickets.get(ticket.id)?.status).toBe("done");
        await desk.setTicketState({ ticketId: ticket.id, status: "open", actorId: "admin-1" });
      }
      return status;
    };

    const resultA = await desk.syncNotionTasks();

    expect(stalled).toBe(true);
    expect(resultA).toMatchObject({ reopened: 0, errors: 0 });
    // Kyle's fresh Done stands in Notion; only a sync that reads the current
    // revision may reset it for the admin reopen.
    expect(notion.tasks.get(taskId)?.status).toBe("Done");
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "Done", resetPending: null });
  });

  it("sets a reopened task back to To do when it is Doing in Notion, not only when Done", async () => {
    const { desk, store, notion, ticket, taskId } = await closedInAdminAndNotion();
    // The reopen's own reset fails, so the marker stays pending.
    notion.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.recordClientReply(clientReply(ticket.id));
    notion.failing = false;
    notion.setStatusInNotion(taskId, "Doing");

    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ reopened: 1, errors: 0 });
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "To do", resetPending: null });
    expect(store.tickets.get(ticket.id)?.status).toBe("open");
  });

  it("skips the Notion call only when the task already reads exactly To do", async () => {
    const { desk, store, notion, ticket, taskId } = await closedInAdminAndNotion();
    notion.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.recordClientReply(clientReply(ticket.id));
    notion.failing = false;
    notion.setStatusInNotion(taskId, "To do");
    const setStatus = vi.spyOn(notion, "setTaskStatus");

    const result = await desk.syncNotionTasks();

    expect(result).toMatchObject({ reopened: 0, errors: 0 });
    expect(setStatus).not.toHaveBeenCalled();
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "To do", resetPending: null });
  });
});

describe("ticket desk: a newer reopen never frees an older reset's live claim", () => {
  it("a reset paused before its Notion PATCH can't set a later Done back to To do after a second reopen", async () => {
    const { desk, store, notion, mailer, ticket, taskId } = await closedInAdminAndNotion();
    // The first reopen's reset claims its token, then its Notion call stalls.
    const setStatus = notion.setTaskStatus.bind(notion);
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    notion.setTaskStatus = async (id, status) => {
      calls += 1;
      if (calls === 1) {
        entered();
        await gate;
      }
      return setStatus(id, status);
    };

    const firstReopen = desk.recordClientReply(clientReply(ticket.id));
    await paused;

    // Meanwhile: Kyle closes the Ticket in the admin again, the client
    // reopens it a second time, Kyle finishes the work in Notion, and the
    // poll runs. Nobody else may reset or finish while the first claim lives.
    await desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: "admin-1" });
    await desk.recordClientReply({ ...clientReply(ticket.id), body: "Still broken." });
    notion.setStatusInNotion(taskId, "Done");
    await desk.syncNotionTasks();
    expect(calls).toBe(1);
    expect(store.tickets.get(ticket.id)?.status).toBe("open");

    // The stalled PATCH lands, then the holder resets once more for the
    // second reopen, and the marker clears.
    release();
    await firstReopen;
    expect(notion.tasks.get(taskId)?.status).toBe("To do");
    expect(store.notionTasks.get(ticket.id)).toMatchObject({ status: "To do", resetPending: null });

    // Kyle's Done now finishes the Ticket, and nothing sets it back.
    notion.setStatusInNotion(taskId, "Done");
    await desk.syncNotionTasks();
    await desk.syncNotionTasks();
    expect(store.tickets.get(ticket.id)?.status).toBe("done");
    expect(notion.tasks.get(taskId)?.status).toBe("Done");
    // Kyle's two admin Dones and the final Notion Done.
    expect(mailer.sentOf("done")).toHaveLength(3);
  });
});
