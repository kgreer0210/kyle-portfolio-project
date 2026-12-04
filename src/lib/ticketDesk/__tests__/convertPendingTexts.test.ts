import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDesk, testKylePhone, testSiteUrl, triageResult } from "@/lib/ticketDesk/testing";

afterEach(() => {
  vi.restoreAllMocks();
});

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: "kyle@kygrsolutions.com" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan" });
  world.store.addOrganization({ id: "org-2", name: "Globex" });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

let sid = 0;
function text(body: string, from = janePhone) {
  sid += 1;
  return { from, to: "+14787775799", body, providerMessageId: `SMconvert${sid}`, mediaCount: 0 };
}

/** Texts that went to clients (Kyle's own alerts left out). */
function clientTexts(sent: Array<{ to: string; body: string }>) {
  return sent.filter((message) => message.to !== testKylePhone);
}

/** The client's current pending group, from the conversation. */
function pendingGroupOf(world: ReturnType<typeof setup>, organizationId = "org-1"): string {
  const group = world.store
    .conversationFor(organizationId)
    .findLast((message) => message.pendingGroupId)?.pendingGroupId;
  if (!group) throw new Error("no pending group");
  return group;
}

function convert(world: ReturnType<typeof setup>, overrides: { title?: string | null } = {}) {
  return world.desk.convertPendingTexts({
    organizationId: "org-1",
    pendingGroupId: pendingGroupOf(world),
    title: overrides.title ?? null,
    actor: kyle,
  });
}

describe("ticket desk: Convert to Ticket", () => {
  it("still reports a double-submitted convert as in a Ticket when resuming its follow-up fails", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await world.desk.receiveClientText(text("the form is broken"));
    const first = await convert(world);
    if (first.status !== "converted") throw new Error(first.status);
    world.store.failNextFollowUpClaim = true;

    expect(await convert(world)).toEqual({ status: "already_in_ticket", ticketId: first.ticket.id });
  });

  it("opens the Ticket at the first text's time, so its timeline never runs backward", async () => {
    const world = setup();
    const { desk, clock } = world;
    clock.set("2026-12-01T09:00:00.000Z");
    await desk.receiveClientText(text("the form is broken"));
    clock.set("2026-12-02T08:00:00.000Z");
    await desk.receiveClientText(text("still broken"));
    clock.set("2026-12-03T12:00:00.000Z");

    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);

    expect(result.ticket).toMatchObject({
      createdAt: "2026-12-01T09:00:00.000Z",
      lastActivityAt: "2026-12-03T12:00:00.000Z",
    });
  });

  it("returns the new Ticket when claiming its follow-up fails, leaving the follow-up for later", async () => {
    const world = setup();
    const { desk, store, notion } = world;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await desk.receiveClientText(text("the form is broken"));
    store.failNextFollowUpClaim = true;

    const result = await convert(world);
    if (result.status !== "converted") throw new Error(`expected converted, got ${result.status}`);
    await result.followUp();
    expect(notion.taskFor(result.ticket.id)).toBeNull();

    // Still owed: the sweep (or converting again) finishes it.
    await desk.resumeUnfinishedFollowUps();
    expect(notion.taskFor(result.ticket.id)).not.toBeNull();
  });

  it("orders an assigned Unmatched text by when it was received, for the reply and the opener", async () => {
    const world = setup();
    const { desk, store, sms, clock } = world;
    const strangerPhone = "+14785550999";
    clock.set("2026-12-02T10:00:00.000Z");
    const unknown = await desk.receiveClientText(text("this is Bob from Acme, the form is down", strangerPhone));
    if (unknown.status !== "unmatched") throw new Error(unknown.status);
    clock.set("2026-12-02T11:00:00.000Z");
    await desk.receiveClientText(text("any news?"));
    clock.set("2026-12-02T11:30:00.000Z");
    await desk.assignUnmatchedText({
      unmatchedTextId: unknown.unmatchedText.id,
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      contactName: "Bob",
    });

    // The reply goes to whoever texted last: Jane, at 11:00.
    const replied = await desk.replyInConversation({
      organizationId: "org-1",
      author: kyle,
      body: "On it",
      requestId: "00000000-0000-4000-8000-0000000000aa",
    });
    expect(replied).toMatchObject({ status: "sent", to: janePhone });
    expect(clientTexts(sms.sent).at(-1)?.to).toBe(janePhone);

    // The Ticket opens with the group's first text: Bob's, at 10:00.
    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);
    expect(result.ticket.description).toBe("this is Bob from Acme, the form is down");
    expect(store.messagesFor(result.ticket.id).map((message) => message.body)).toEqual(["any news?"]);
  });

  it("opens one Text Ticket holding every text in the group, then triages it and makes its Notion task", async () => {
    const world = setup();
    const { desk, store, sms, notion, mailer } = world;
    await desk.receiveClientText(text("hey Kyle"));
    await desk.receiveClientText(text("the contact form is broken again\nno emails since Monday"));
    const alertsBefore = store.relayAlerts.length;

    const result = await convert(world);
    if (result.status !== "converted") throw new Error(`expected converted, got ${result.status}`);
    const { ticket } = result;

    expect(ticket).toMatchObject({
      organizationId: "org-1",
      channel: "text",
      status: "open",
      createdBy: null,
      title: "hey Kyle",
      description: "hey Kyle",
    });
    expect(store.tickets.size).toBe(1);
    expect(store.messagesFor(ticket.id).map((message) => message.body)).toEqual([
      "the contact form is broken again\nno emails since Monday",
    ]);
    expect(store.conversationFor("org-1").map((message) => [message.pendingState, message.ticketId])).toEqual([
      ["converted", ticket.id],
      ["converted", ticket.id],
    ]);
    // Not yet: triage and the Notion task run after the response.
    expect(notion.taskFor(ticket.id)).toBeNull();

    await result.followUp();

    expect(store.tickets.get(ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(notion.taskFor(ticket.id)).toMatchObject({
      title: "hey Kyle",
      triageSummary: "Client needs the contact form fixed.",
    });
    expect(store.followUps.get(ticket.id)).toMatchObject({ kind: "convert", done: true });
    // The client gets no message, and Kyle no new alert (he's already there).
    expect(clientTexts(sms.sent)).toEqual([]);
    expect(mailer.sent).toEqual([]);
    expect(store.relayAlerts.length).toBe(alertsBefore);
  });

  it("uses Kyle's edited title", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("hey Kyle"));

    const result = await convert(world, { title: "  Contact form not sending  " });

    expect(result).toMatchObject({ status: "converted", ticket: { title: "Contact form not sending" } });
  });

  it("makes one Ticket from a double-submit, with one triage and one Notion task", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("the form is broken"));

    const [first, second] = await Promise.all([convert(world), convert(world)]);
    for (const result of [first, second]) {
      if ("followUp" in result && result.followUp) await result.followUp();
    }

    expect(world.store.tickets.size).toBe(1);
    const [ticketId] = world.store.tickets.keys();
    expect([first.status, second.status].sort()).toEqual(["already_in_ticket", "converted"]);
    expect(second).toMatchObject({ ticketId });
    expect(world.triage.requests).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
  });

  it("converts texts Kyle already answered or archived", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("thanks!"));
    await world.desk.dismissPendingTexts({ organizationId: "org-1", pendingGroupId: pendingGroupOf(world) });
    const archivedGroup = pendingGroupOf(world);
    await world.desk.receiveClientText(text("oh, and the form is broken"));
    await world.desk.replyInConversation({
      organizationId: "org-1",
      author: kyle,
      body: "On it",
      requestId: "00000000-0000-4000-8000-000000000001",
    });
    expect(world.store.conversationFor("org-1").map((message) => message.pendingState)).toEqual([
      "archived",
      "answered",
      null,
    ]);

    const answered = await convert(world);
    const archived = await world.desk.convertPendingTexts({
      organizationId: "org-1",
      pendingGroupId: archivedGroup,
      title: null,
      actor: kyle,
    });

    expect(answered).toMatchObject({ status: "converted", ticket: { title: "oh, and the form is broken" } });
    expect(archived).toMatchObject({ status: "converted", ticket: { title: "thanks!" } });
    expect(world.store.conversationFor("org-1").map((message) => message.pendingState)).toEqual([
      "converted",
      "converted",
      null,
    ]);
  });

  it("texts Kyle's replies on the converted Ticket back to the client's number", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("the form is broken"));
    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);

    await world.desk.recordKyleReply({
      ticketId: result.ticket.id,
      author: kyle,
      body: "Fixed it",
      channel: "portal",
      visibility: "public",
    });

    expect(clientTexts(world.sms.sent)).toEqual([{ to: janePhone, body: "Fixed it", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` }]);
  });

  it("lets the client's next text join the converted Ticket", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("the form is broken"));
    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);

    const next = await world.desk.receiveClientText(text("any news?"));

    expect(next).toMatchObject({ status: "joined", ticket: { id: result.ticket.id } });
  });

  it("converts texts an Unmatched assignment moved into the conversation, texting replies back to that number", async () => {
    const world = setup();
    const stranger = "+14785550188";
    const received = await world.desk.receiveClientText(text("this is Bob, the form is broken", stranger));
    if (received.status !== "unmatched") throw new Error(received.status);
    const assigned = await world.desk.assignUnmatchedText({
      unmatchedTextId: received.unmatchedText.id,
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      contactName: "Bob",
    });
    if (assigned.status !== "assigned") throw new Error(assigned.status);

    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);
    await world.desk.recordKyleReply({
      ticketId: result.ticket.id,
      author: kyle,
      body: "On it, Bob",
      channel: "portal",
      visibility: "public",
    });

    expect(result.ticket.title).toBe("this is Bob, the form is broken");
    expect(clientTexts(world.sms.sent)).toContainEqual({ to: stranger, body: "On it, Bob", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` });
  });

  it("is not found for another client's group", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("hello"));

    const result = await world.desk.convertPendingTexts({
      organizationId: "org-2",
      pendingGroupId: pendingGroupOf(world),
      title: null,
      actor: kyle,
    });

    expect(result).toEqual({ status: "not_found" });
    expect(world.store.tickets.size).toBe(0);
  });
});

describe("ticket desk: a converted Ticket's triage and Notion task resume after a failure", () => {
  it("leaves the follow-up open when triage fails, and the daily sweep triages it (one Notion task)", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.triage.next = new Error("OpenRouter is down");
    await world.desk.receiveClientText(text("the form is broken"));
    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);

    await result.followUp();
    expect(world.store.tickets.get(result.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(result.ticket.id)?.done).toBe(false);

    world.triage.next = { triage: triageResult({ summary: "Form fix." }), hasScope: false };
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });

    expect(world.store.tickets.get(result.ticket.id)).toMatchObject({ aiTriagedAt: expect.any(String) });
    expect(world.triage.requests).toHaveLength(2);
    // The task was made on the first run, without a summary; it isn't made twice.
    expect(world.notion.tasks.size).toBe(1);
    expect(world.store.followUps.get(result.ticket.id)?.done).toBe(true);
  });

  it("leaves the follow-up open while Notion is down, and the sweep makes the task once, without triaging again", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.notion.failing = true;
    await world.desk.receiveClientText(text("the form is broken"));
    const result = await convert(world);
    if (result.status !== "converted") throw new Error(result.status);

    await result.followUp();
    expect(world.notion.taskFor(result.ticket.id)).toBeNull();
    expect(world.store.followUps.get(result.ticket.id)?.done).toBe(false);

    world.notion.failing = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(world.notion.taskFor(result.ticket.id)?.triageSummary).toBe("Client needs the contact form fixed.");
    expect(world.triage.requests).toHaveLength(1);
    expect(world.store.followUps.get(result.ticket.id)?.done).toBe(true);
  });

  it("is finished by converting again when the request dies after the commit", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("the form is broken"));
    world.store.loseNextCommitResponse = true;

    await expect(convert(world)).rejects.toThrow();
    expect(world.store.tickets.size).toBe(1);

    world.store.expireFollowUpClaims();
    const again = await convert(world);
    expect(again.status).toBe("already_in_ticket");
    if (again.status !== "already_in_ticket" || !again.followUp) throw new Error("expected a resumed follow-up");
    await again.followUp();

    const [ticketId] = world.store.tickets.keys();
    expect(world.notion.taskFor(ticketId)).not.toBeNull();
    expect(world.store.followUps.get(ticketId)?.done).toBe(true);
  });
});

describe("ticket desk: Add to Ticket", () => {
  function attach(world: ReturnType<typeof setup>, ticketId: string) {
    return world.desk.attachPendingTexts({
      organizationId: "org-1",
      pendingGroupId: pendingGroupOf(world),
      ticketId,
    });
  }

  it("joins the group to the client's Open Ticket, with no alert or client message", async () => {
    const world = setup();
    // An Open Ticket would catch new texts on arrival: hold the texts first.
    await world.desk.receiveClientText(text("one more thing"));
    await world.desk.receiveClientText(text("the footer too"));
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal", status: "open" });
    const alertsBefore = world.store.relayAlerts.length;

    const result = await attach(world, ticket.id);

    expect(result).toEqual({ status: "attached", ticketId: ticket.id, reopened: false });
    expect(world.store.messagesFor(ticket.id).map((message) => [message.body, message.channel, message.visibility])).toEqual([
      ["one more thing", "text", "public"],
      ["the footer too", "text", "public"],
    ]);
    expect(world.store.conversationFor("org-1").map((message) => [message.pendingState, message.ticketId])).toEqual([
      ["attached", ticket.id],
      ["attached", ticket.id],
    ]);
    expect(world.store.tickets.get(ticket.id)?.lastActivityAt).toBe(world.clock.now().toISOString());
    expect(world.store.relayAlerts.length).toBe(alertsBefore);
    expect(clientTexts(world.sms.sent)).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
  });

  it("reopens a Done Ticket and sets its Notion task back to To do", async () => {
    const world = setup();
    const ticket = world.store.seedTicket({ organizationId: "org-1", status: "done", doneAt: "2026-11-30T12:00:00.000Z" });
    world.notion.tasks.set("notion-done", {
      ticketId: ticket.id,
      title: ticket.title,
      status: "Done",
      clientPageId: null,
      triageSummary: null,
    });
    await world.store.saveTicketNotionTask({ ticketId: ticket.id, organizationId: "org-1", taskId: "notion-done" });
    world.store.notionTasks.set(ticket.id, { ...world.store.notionTasks.get(ticket.id)!, status: "Done" });
    await world.desk.receiveClientText(text("it broke again"));

    const result = await attach(world, ticket.id);

    expect(result).toEqual({ status: "attached", ticketId: ticket.id, reopened: true });
    expect(world.store.tickets.get(ticket.id)).toMatchObject({ status: "open", doneAt: null });
    expect(world.notion.tasks.get("notion-done")?.status).toBe("To do");
    expect(world.store.notionTasks.get(ticket.id)).toMatchObject({ status: "To do", resetPending: null });
  });

  it("is safe to repeat, and refuses texts already in a Ticket", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("one more thing"));
    const ticket = world.store.seedTicket({ organizationId: "org-1", status: "done" });

    await attach(world, ticket.id);
    const again = await attach(world, ticket.id);
    const convertAfter = await convert(world);

    expect(again).toEqual({ status: "already_in_ticket", ticketId: ticket.id });
    expect(convertAfter).toMatchObject({ status: "already_in_ticket", ticketId: ticket.id });
    expect(world.store.messagesFor(ticket.id)).toHaveLength(1);
    expect(world.store.tickets.size).toBe(1);
  });

  it("refuses another client's Ticket and moves nothing", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("one more thing"));
    const other = world.store.seedTicket({ organizationId: "org-2", status: "done" });

    const result = await attach(world, other.id);

    expect(result).toEqual({ status: "ticket_not_found" });
    expect(world.store.messagesFor(other.id)).toEqual([]);
    expect(world.store.tickets.get(other.id)?.status).toBe("done");
    expect(world.store.conversationFor("org-1")[0]).toMatchObject({ pendingState: "pending", ticketId: null });
  });
});
