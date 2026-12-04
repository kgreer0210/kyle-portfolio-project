import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone, triageResult } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const strangerPhone = "+14785550999";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: janePhone });
  return world;
}

type World = ReturnType<typeof setup>;

async function clientText(world: World, body: string, sid: string, from = janePhone) {
  return world.desk.receiveClientText({ from, body, providerMessageId: sid, mediaCount: 0 });
}

/** A Text Ticket, then a second text that joins it (the one `#new` splits off). */
async function ticketWithJoinedText(world: World) {
  world.store.seedTextTicket({
    organizationId: "org-1",
    fromNumber: janePhone,
    title: "can you swap the hero image?",
    description: "can you swap the hero image?",
    createdAt: "2026-12-02T15:00:00.000Z",
    aiTriagedAt: "2026-12-02T15:00:00.000Z",
  });
  world.clock.set("2026-12-02T16:00:00.000Z");
  await clientText(world, "Separate thing: our domain renews next week", "SMin2");
}

const splitReply = { body: "#new I'll handle the renewal", providerMessageId: "SMkyle-split" };

function textsTo(world: World, to: string, body?: string) {
  return world.sms.sent.filter((m) => m.to === to && (body === undefined || m.body === body));
}

function splitAlerts(world: World) {
  return textsTo(world, testKylePhone).filter((m) => m.body.includes("Split from #"));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: a `#new` whose request fails after the commit", () => {
  it("is finished by Twilio's retry: reply, triage, Kyle's alert and the Notion task, each once", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});

    // The split commits, but its response is lost: the webhook answers 500.
    world.store.loseNextCommitResponse = true;
    await expect(world.desk.receiveRelayReply(splitReply)).rejects.toThrow();
    const newTicket = [...world.store.tickets.values()].at(-1)!;
    expect(newTicket.title).toBe("Separate thing: our domain renews next week");
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(0);
    expect(world.notion.taskFor(newTicket.id)).toBeNull();

    // Twilio retries the same MessageSid: the reply goes out now, and the
    // rest runs after the response.
    const retry = await world.desk.receiveRelayReply(splitReply);
    expect(retry.status).toBe("duplicate");
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();

    expect(world.store.tickets.get(newTicket.id)?.aiTriagedAt).not.toBeNull();
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.notion.taskFor(newTicket.id)).not.toBeNull();

    // A further retry has nothing left to do.
    world.store.expireFollowUpClaims();
    const again = await world.desk.receiveRelayReply(splitReply);
    expect(again).toEqual({ status: "duplicate" });
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    expect(splitAlerts(world)).toHaveLength(1);
    // Only the split-off Ticket: the seeded one was triaged and tasked before.
    expect(world.notion.tasks.size).toBe(1);
    expect(world.triage.requests).toHaveLength(1);
  });

  it("resumes only what is left after the request died mid-follow-up, once its claim expires", async () => {
    const world = setup();
    await ticketWithJoinedText(world);

    // The split and the reply go out, but the after-response follow-up never runs.
    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);

    // A retry while the first request's claim is live does nothing.
    expect(await world.desk.receiveRelayReply(splitReply)).toEqual({ status: "duplicate" });

    // Once the lease runs out, a retry resumes the rest without resending the reply.
    world.store.expireFollowUpClaims();
    const retry = await world.desk.receiveRelayReply(splitReply);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();

    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.notion.taskFor(first.ticket.id)).not.toBeNull();

    // The dead request's follow-up, if it ever ran, sends nothing again.
    await first.followUp();
    expect(splitAlerts(world)).toHaveLength(1);
  });
});

describe("ticket desk: an Unmatched assignment whose request fails after the commit", () => {
  it("is finished by assigning again: triage, the Notion task and the welcome text, each once", async () => {
    const world = setup();
    const recorded = await clientText(world, "hi, this is Bob, the site is down", "SMbob", strangerPhone);
    if (recorded.status !== "unmatched") throw new Error(recorded.status);
    vi.spyOn(console, "error").mockImplementation(() => {});

    world.store.loseNextCommitResponse = true;
    await expect(
      world.desk.assignUnmatchedText({ unmatchedTextId: recorded.unmatchedText.id, organization: acme, contactName: "Bob" }),
    ).rejects.toThrow();
    const ticket = [...world.store.tickets.values()].at(-1)!;
    expect(world.notion.taskFor(ticket.id)).toBeNull();
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(0);

    // Kyle clicks Assign again: it was assigned, and the follow-up resumes.
    const again = await world.desk.assignUnmatchedText({
      unmatchedTextId: recorded.unmatchedText.id,
      organization: acme,
      contactName: "Bob",
    });
    expect(again).toMatchObject({ status: "already_resolved", outcome: "assigned" });
    if (again.status !== "already_resolved" || !again.followUp) throw new Error("expected a resumed follow-up");
    await again.followUp();

    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(world.notion.taskFor(ticket.id)).not.toBeNull();
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);

    // Nothing is sent or created twice on a further retry.
    world.store.expireFollowUpClaims();
    const third = await world.desk.assignUnmatchedText({
      unmatchedTextId: recorded.unmatchedText.id,
      organization: acme,
      contactName: "Bob",
    });
    expect(third).toEqual({ status: "already_resolved", outcome: "assigned" });
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
    expect(world.triage.requests).toHaveLength(1);
  });
});

describe("ticket desk: follow-up steps that fail are retried, never marked done", () => {
  it("keeps a split open when its reply can't be read back, then delivers it once", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});

    world.store.loseNextCommitResponse = true;
    await expect(world.desk.receiveRelayReply(splitReply)).rejects.toThrow();

    // The retry's read of Kyle's reply fails: nothing is marked delivered.
    vi.spyOn(world.store, "getMessage").mockRejectedValueOnce(new Error("db blip"));
    const retry = await world.desk.receiveRelayReply(splitReply);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(0);
    const newTicket = [...world.store.tickets.values()].at(-1)!;
    expect(world.store.followUps.get(newTicket.id)?.done).toBe(false);

    // The daily sweep delivers it, once.
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    expect(world.store.followUps.get(newTicket.id)?.done).toBe(true);
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 0, errors: 0 });
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
  });

  it("tells Kyle when a resumed split's reply is gone", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});

    world.store.loseNextCommitResponse = true;
    await expect(world.desk.receiveRelayReply(splitReply)).rejects.toThrow();
    vi.spyOn(world.store, "getMessage").mockResolvedValueOnce(null);
    const retry = await world.desk.receiveRelayReply(splitReply);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();

    const newTicket = [...world.store.tickets.values()].at(-1)!;
    expect(textsTo(world, testKylePhone).some((m) => m.body.includes(`your reply on #${newTicket.number}`))).toBe(true);
    expect(world.store.followUps.get(newTicket.id)?.done).toBe(true);
  });

  it("keeps the follow-up open while Notion is down, and the sweep keeps triage's summary and flags", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.triage.next = {
      triage: triageResult({ summary: "Domain renewal next week.", suggested_priority: "urgent" }),
      hasScope: false,
    };
    world.notion.failing = true;

    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    await first.followUp();
    expect(world.notion.taskFor(first.ticket.id)).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.done).toBe(false);
    expect(splitAlerts(world)).toHaveLength(1);
    expect(splitAlerts(world)[0].body).toContain("⚠ urgent");

    world.notion.failing = false;
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });
    expect(world.notion.taskFor(first.ticket.id)?.triageSummary).toBe("Domain renewal next week.");
    expect(world.store.followUps.get(first.ticket.id)?.done).toBe(true);
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.triage.requests).toHaveLength(1);
  });

  it("gives a resumed split alert the saved triage flags", async () => {
    const world = setup();
    await ticketWithJoinedText(world);

    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    // As if triage ran and was saved, then the request died before the alert
    // (its after-response follow-up never runs here).
    world.store.followUps.get(first.ticket.id)!.triage = { summary: "saved summary", flags: ["⚠ urgent"] };
    world.store.tickets.get(first.ticket.id)!.aiTriagedAt = "2026-12-02T16:00:00.000Z";

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(splitAlerts(world)).toHaveLength(1);
    expect(splitAlerts(world)[0].body).toContain("⚠ urgent");
    expect(world.notion.taskFor(first.ticket.id)?.triageSummary).toBe("saved summary");
    expect(world.triage.requests).toEqual([]);
  });
});

describe("ticket desk: a follow-up send is marked only after it succeeded", () => {
  it("keeps a reply that couldn't be sent (text and email both failed) owed, then delivers it once", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    world.sms.failing = true;
    world.mailer.failing = true;

    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    await first.followUp();
    const entry = world.store.followUps.get(first.ticket.id)!;
    // Not marked delivered, and the failed attempt was cleared: still owed.
    expect(entry).toMatchObject({ replyDelivered: false, replyAttempted: false, done: false });
    expect(world.mailer.sentOf("reply")).toHaveLength(0);

    world.sms.failing = false;
    world.mailer.failing = false;
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    expect(world.store.followUps.get(first.ticket.id)).toMatchObject({ replyDelivered: true, done: true });

    // Nothing is sent again.
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
  });

  it("never resends a reply whose request died mid-send, and tells Kyle to check it", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});

    world.store.loseNextCommitResponse = true;
    await expect(world.desk.receiveRelayReply(splitReply)).rejects.toThrow();
    const newTicket = [...world.store.tickets.values()].at(-1)!;
    // As if a resume started the send and its request died before the outcome.
    world.store.followUps.get(newTicket.id)!.replyAttempted = true;

    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });

    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(0);
    expect(world.mailer.sentOf("reply")).toHaveLength(0);
    expect(textsTo(world, testKylePhone).some((m) => m.body.includes(`Check #${newTicket.number}`))).toBe(true);
    expect(world.store.followUps.get(newTicket.id)).toMatchObject({ replyDelivered: true, done: true });
  });

  it("retries Kyle's confirming alert when the gateway fails, and sends it once", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    world.sms.failing = true;

    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    await first.followUp();
    // The reply reached the client by email; the alert didn't go.
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
    expect(world.store.followUps.get(first.ticket.id)).toMatchObject({
      replyDelivered: true,
      kyleAlerted: false,
      kyleAlertAttempted: false,
      done: false,
    });

    world.sms.failing = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
    expect(world.store.followUps.get(first.ticket.id)).toMatchObject({ kyleAlerted: true, done: true });
  });

  it("keeps an assignment's follow-up open when the welcome text fails, and welcomes once on resume", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const unmatched = await world.desk.receiveClientText({
      from: strangerPhone,
      body: "Hi, it's Sam at Acme",
      providerMessageId: "SMstranger-w",
      mediaCount: 0,
    });
    if (unmatched.status !== "unmatched") throw new Error(unmatched.status);
    world.sms.failing = true;
    const assigned = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.unmatchedText.id,
      organization: acme,
      contactName: "Sam",
    });
    if (assigned.status !== "assigned") throw new Error(assigned.status);
    await assigned.followUp();
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(false);

    world.sms.failing = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(true);
  });

  it("saves triage's flags before marking the Ticket triaged, so a failed save never loses them", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.triage.next = {
      triage: triageResult({ summary: "Domain renewal next week.", suggested_priority: "urgent" }),
      hasScope: false,
    };
    vi.spyOn(world.store, "saveTicketFollowUpTriage").mockRejectedValueOnce(new Error("db blip"));

    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    await first.followUp();

    // The save failed: the Ticket isn't marked triaged with nothing saved.
    expect(world.store.tickets.get(first.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.triage).toBeNull();
  });
});
