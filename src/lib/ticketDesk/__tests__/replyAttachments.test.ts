import { afterEach, describe, expect, it, vi } from "vitest";
import { maxTicketAttachmentBytes, maxTicketAttachmentsPerSubmission } from "@/lib/crm";
import { createTestDesk, testAdminEmail, testKylePhone, created } from "@/lib/ticketDesk/testing";

const client = { id: "user-1", email: "jane@acme.com" };
const kyle = { id: "admin-1", email: testAdminEmail };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email],
  });
  return world;
}

function file(name: string, size = 10) {
  return new File([new Uint8Array(size)], name, { type: "image/png" });
}

/** A Done Portal Ticket with a Notion task that is Done too. */
async function doneTicketWithTask(world: ReturnType<typeof setup>) {
  const { ticket, followUp } = created(await world.desk.createPortalTicket({
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
    author: client,
    title: "Contact form broken",
    description: "Submissions aren't arriving.",
  }));
  await followUp();
  const taskId = world.notion.taskFor(ticket.id)!.taskId;
  world.notion.setStatusInNotion(taskId, "Done");
  await world.desk.syncNotionTasks();
  expect(world.store.tickets.get(ticket.id)?.status).toBe("done");
  return { ticket, taskId };
}

function alertsToKyle(world: ReturnType<typeof setup>) {
  return world.sms.sent.filter((message) => message.to === testKylePhone);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: reply attachments", () => {
  it("still reopens the Notion task and alerts Kyle when the upload fails after the reply commits", async () => {
    const world = setup();
    const { ticket, taskId } = await doneTicketWithTask(world);
    const alertsBefore = alertsToKyle(world).length;
    world.store.attachFiles = async () => {
      throw Object.assign(new Error("upload failed for screenshot-of-jane.png"), { status: 500 });
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await world.desk.recordClientReply({
      ticketId: ticket.id,
      author: client,
      body: "Still broken, see screenshot",
      channel: "portal",
      files: [file("screenshot-of-jane.png")],
    });

    expect(result).toMatchObject({ status: "posted", attachmentsFailed: true });
    expect(world.store.tickets.get(ticket.id)?.status).toBe("open");
    expect(world.notion.tasks.get(taskId)?.status).toBe("To do");
    expect(world.store.notionTasks.get(ticket.id)?.status).toBe("To do");
    expect(alertsToKyle(world)).toHaveLength(alertsBefore + 1);
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain("screenshot");
    expect(logged).not.toContain("Still broken");
  });

  it("reports no attachment failure when the upload works", async () => {
    const world = setup();
    const ticket = world.store.seedTicket({ organizationId: "org-1" });

    const result = await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "Here's the mockup",
      channel: "portal",
      visibility: "public",
      files: [file("mockup.png")],
    });

    expect(result).toMatchObject({ status: "posted", attachmentsFailed: false });
    expect(world.store.attachments).toEqual([
      expect.objectContaining({ ticketId: ticket.id, fileNames: ["mockup.png"] }),
    ]);
  });

  it.each([
    ["a file over the size limit", () => [file("huge.png", maxTicketAttachmentBytes + 1)]],
    [
      "too many files",
      () => Array.from({ length: maxTicketAttachmentsPerSubmission + 1 }, (_, i) => file(`f${i}.png`)),
    ],
  ])("saves nothing for %s", async (_name, files) => {
    const world = setup();
    const { ticket } = await doneTicketWithTask(world);
    const messagesBefore = world.store.messagesFor(ticket.id).length;

    const result = await world.desk.recordClientReply({
      ticketId: ticket.id,
      author: client,
      body: "See attached",
      channel: "portal",
      files: files(),
    });

    expect(result).toMatchObject({ status: "invalid_attachments", error: expect.any(String) });
    expect(world.store.messagesFor(ticket.id)).toHaveLength(messagesBefore);
    expect(world.store.tickets.get(ticket.id)?.status).toBe("done");
    expect(world.store.attachments).toEqual([]);
  });
});

describe("ticket desk: new portal ticket attachments", () => {
  const newTicket = (files: File[]) => ({
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" as const },
    author: client,
    title: "Contact form broken",
    description: "Submissions aren't arriving.",
    files,
  });

  it("keeps the Ticket and still triages, alerts Kyle and creates the Notion task when the upload fails", async () => {
    const world = setup();
    world.store.attachFiles = async () => {
      throw Object.assign(new Error("upload failed for screenshot-of-jane.png"), { status: 500 });
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await world.desk.createPortalTicket(newTicket([file("screenshot-of-jane.png")]));
    if (result.status !== "created") throw new Error(`expected created, got ${result.status}`);
    await result.followUp();

    expect(result.attachmentsFailed).toBe(true);
    expect(world.store.tickets.size).toBe(1);
    expect(world.store.tickets.get(result.ticket.id)).toMatchObject({ channel: "portal", status: "open" });
    expect(alertsToKyle(world)).toHaveLength(1);
    expect(alertsToKyle(world)[0].body).toMatch(/^\[#\d+ Acme\] Contact form broken/);
    expect(world.notion.taskFor(result.ticket.id)).not.toBeNull();
    expect(
      world.store.messagesFor(result.ticket.id).some((message) => message.visibility === "internal"),
    ).toBe(true);
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain("screenshot");
    expect(logged).not.toContain("Submissions");
  });

  it("reports no attachment failure when the upload works", async () => {
    const world = setup();

    const result = created(await world.desk.createPortalTicket(newTicket([file("mockup.png")])));

    expect(result.attachmentsFailed).toBe(false);
    expect(world.store.attachments).toEqual([
      expect.objectContaining({ ticketId: result.ticket.id, fileNames: ["mockup.png"] }),
    ]);
  });

  it.each([
    ["a file over the size limit", () => [file("huge.png", maxTicketAttachmentBytes + 1)]],
    [
      "too many files",
      () => Array.from({ length: maxTicketAttachmentsPerSubmission + 1 }, (_, i) => file(`f${i}.png`)),
    ],
  ])("creates nothing for %s", async (_name, files) => {
    const world = setup();

    const result = await world.desk.createPortalTicket(newTicket(files()));

    expect(result).toEqual({ status: "invalid_attachments", error: expect.any(String) });
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.attachments).toEqual([]);
    expect(alertsToKyle(world)).toEqual([]);
  });
});
