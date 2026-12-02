import { describe, expect, it, vi } from "vitest";
import { createTestDesk, testAdminEmail } from "@/lib/ticketDesk/testing";

const client = { id: "user-1", email: "jane@acme.com" };
const kyle = { id: "admin-1", email: testAdminEmail };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email, "bob@acme.com"],
  });
  return world;
}

function portalTicket() {
  return {
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" as const },
    author: client,
    title: "Contact form broken",
    description: "Submissions aren't arriving.",
    files: [] as File[],
  };
}

describe("ticket desk: Portal Ticket created", () => {
  it("opens a Portal Ticket, then triages it and alerts Kyle with the result", async () => {
    const { desk, store, mailer, clock } = setup();

    const { ticket, followUp } = await desk.createPortalTicket(portalTicket());

    expect(store.tickets.get(ticket.id)).toMatchObject({
      status: "open",
      channel: "portal",
      organizationId: "org-1",
      createdBy: client.id,
      title: "Contact form broken",
      lastActivityAt: clock.now().toISOString(),
    });
    // Nothing is sent before the follow-up runs (after the response).
    expect(mailer.sent).toEqual([]);

    await followUp();

    expect(store.tickets.get(ticket.id)).toMatchObject({
      priority: "high",
      category: "website",
      aiTriagedAt: clock.now().toISOString(),
    });
    const [alert] = mailer.sentOf("ticket_created");
    expect(alert).toMatchObject({
      to: [testAdminEmail],
      createdByEmail: client.email,
      triage: {
        summary: "Client needs the contact form fixed.",
        appliedPriority: "high",
        billingAssessment: "Likely covered by the monthly plan (minor work).",
      },
    });
    // Clients get nothing on creation.
    expect(mailer.sent).toHaveLength(1);
  });

  it("records the triage analysis only as an internal note", async () => {
    const { desk, store } = setup();

    const { ticket, followUp } = await desk.createPortalTicket(portalTicket());
    await followUp();

    const notes = store.messagesFor(ticket.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ visibility: "internal", isSystem: true, authorId: null });
    expect(notes[0].body).toContain("AI TRIAGE (internal");
  });

  it("keeps the Ticket and still alerts Kyle when triage fails", async () => {
    const { desk, store, mailer, triage } = setup();
    triage.next = new Error("OpenRouter is down");
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { ticket, followUp } = await desk.createPortalTicket(portalTicket());
    await expect(followUp()).resolves.toBeUndefined();

    expect(store.tickets.get(ticket.id)).toMatchObject({
      status: "open",
      priority: "normal",
      aiTriagedAt: null,
    });
    expect(store.messagesFor(ticket.id)).toEqual([]);
    expect(mailer.sentOf("ticket_created")).toMatchObject([{ to: [testAdminEmail], triage: null }]);
  });

  it("saves attachments on the new Ticket", async () => {
    const { desk, store } = setup();

    const { ticket } = await desk.createPortalTicket({
      ...portalTicket(),
      files: [new File(["x"], "screenshot.png")],
    });

    expect(store.attachments).toMatchObject([
      { ticketId: ticket.id, visibility: "public", fileNames: ["screenshot.png"] },
    ]);
  });
});

describe("ticket desk: client reply", () => {
  it.each(["waiting_on_client", "done"] as const)(
    "reopens a %s Ticket and tells Kyle and the other client contacts",
    async (status) => {
      const { desk, store, mailer, clock } = setup();
      const seeded = store.seedTicket({
        organizationId: "org-1",
        status,
        doneAt: status === "done" ? "2026-11-30T10:00:00.000Z" : null,
      });

      const result = await desk.recordClientReply({
        ticketId: seeded.id,
        author: client,
        body: "Still broken on mobile.",
        channel: "portal",
      });

      expect(result.status).toBe("posted");
      expect(store.tickets.get(seeded.id)).toMatchObject({
        status: "open",
        doneAt: null,
        lastActivityAt: clock.now().toISOString(),
      });
      expect(store.messagesFor(seeded.id)).toMatchObject([
        { body: "Still broken on mobile.", visibility: "public", channel: "portal", authorId: client.id },
      ]);
      expect(mailer.sentOf("reply", "admin")).toMatchObject([{ to: [testAdminEmail] }]);
      expect(mailer.sentOf("reply", "client")).toMatchObject([{ to: ["bob@acme.com"] }]);
    },
  );

  it("leaves an Open Ticket Open", async () => {
    const { desk, store } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "open" });

    await desk.recordClientReply({
      ticketId: seeded.id,
      author: client,
      body: "One more thing.",
      channel: "portal",
    });

    expect(store.tickets.get(seeded.id)?.status).toBe("open");
  });

  it("records an emailed reply on the Email Channel, once per Message-ID", async () => {
    const { desk, store, mailer } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "waiting_on_client" });
    const reply = {
      ticketId: seeded.id,
      author: client,
      body: "Here's the login.",
      channel: "email" as const,
      externalMessageId: "<abc@mail.gmail.com>",
    };

    const first = await desk.recordClientReply(reply);
    const retry = await desk.recordClientReply(reply);

    expect(first.status).toBe("posted");
    expect(retry.status).toBe("duplicate");
    expect(store.messagesFor(seeded.id)).toMatchObject([{ channel: "email" }]);
    expect(mailer.sentOf("reply", "admin")).toHaveLength(1);
  });

  it("returns not_found for an unknown Ticket", async () => {
    const { desk } = setup();

    const result = await desk.recordClientReply({
      ticketId: "missing",
      author: client,
      body: "Hello?",
      channel: "portal",
    });

    expect(result).toEqual({ status: "not_found" });
  });
});

describe("ticket desk: Kyle's reply", () => {
  it("sends a public reply to the client without changing the Ticket state", async () => {
    const { desk, store, mailer } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "waiting_on_client" });

    await desk.recordKyleReply({
      ticketId: seeded.id,
      author: kyle,
      body: "Fixed, can you check?",
      visibility: "public",
      channel: "portal",
    });

    expect(store.tickets.get(seeded.id)?.status).toBe("waiting_on_client");
    expect(mailer.sentOf("reply", "client")).toMatchObject([
      { to: [client.email, "bob@acme.com"], body: "Fixed, can you check?" },
    ]);
    // Kyle is the author, so he isn't emailed his own reply.
    expect(mailer.sentOf("reply", "admin")).toEqual([]);
  });

  it("keeps internal notes away from the client", async () => {
    const { desk, store, mailer } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "open" });

    await desk.recordKyleReply({
      ticketId: seeded.id,
      author: kyle,
      body: "Their host is flaky.",
      visibility: "internal",
      channel: "portal",
    });

    expect(store.messagesFor(seeded.id)).toMatchObject([{ visibility: "internal" }]);
    expect(mailer.sent).toEqual([]);
  });
});

describe("ticket desk: Kyle sets the Ticket state", () => {
  it("moves a Ticket to Done and sends the client one Done email", async () => {
    const { desk, store, mailer, clock } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "open" });

    const result = await desk.setTicketState({ ticketId: seeded.id, status: "done", actorId: kyle.id });
    const again = await desk.setTicketState({ ticketId: seeded.id, status: "done", actorId: kyle.id });

    expect(result.status).toBe("changed");
    expect(again.status).toBe("unchanged");
    expect(store.tickets.get(seeded.id)).toMatchObject({
      status: "done",
      doneAt: clock.now().toISOString(),
    });
    expect(mailer.sentOf("done")).toMatchObject([{ to: [client.email, "bob@acme.com"] }]);
    expect(store.messagesFor(seeded.id)).toMatchObject([
      { visibility: "public", isSystem: true, body: "Status changed from Open to Done." },
    ]);
  });

  it("changes to Waiting on client silently", async () => {
    const { desk, store, mailer } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "open" });

    await desk.setTicketState({ ticketId: seeded.id, status: "waiting_on_client", actorId: kyle.id });

    expect(store.tickets.get(seeded.id)?.status).toBe("waiting_on_client");
    expect(mailer.sent).toEqual([]);
  });

  it("rejects a state that isn't one of the three", async () => {
    const { desk, store } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "open" });

    const result = await desk.setTicketState({ ticketId: seeded.id, status: "resolved", actorId: kyle.id });

    expect(result.status).toBe("invalid");
    expect(store.tickets.get(seeded.id)?.status).toBe("open");
  });

  it("reports a conflict, and sends nothing, if the Ticket moved meanwhile", async () => {
    const { desk, store, mailer } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1", status: "open" });
    const realUpdate = store.updateTicket.bind(store);
    // Someone else marks it Done between our read and our write.
    store.updateTicket = async (id, patch, options) => {
      await realUpdate(id, { status: "done" });
      return realUpdate(id, patch, options);
    };

    const result = await desk.setTicketState({ ticketId: seeded.id, status: "done", actorId: kyle.id });

    expect(result.status).toBe("conflict");
    expect(mailer.sent).toEqual([]);
  });
});
