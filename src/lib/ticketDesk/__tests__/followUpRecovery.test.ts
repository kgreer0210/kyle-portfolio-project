import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "@/lib/ticketDesk/desk";
import { createTestDesk, triageResult } from "@/lib/ticketDesk/testing";

const strangerPhone = "+14785550999";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.example"] });
  return world;
}

type World = ReturnType<typeof setup>;

async function clientText(world: World, body: string, sid: string, from = strangerPhone) {
  return world.desk.receiveClientText({ from, body, providerMessageId: sid, mediaCount: 0 });
}

/** An Unmatched text from Bob, assigned to Acme: the follow-up is left to run. */
async function assignedText(world: World) {
  const recorded = await clientText(world, "Separate thing: our domain renews next week", "SMbob");
  if (recorded.status !== "unmatched") throw new Error(recorded.status);
  const assigned = await world.desk.assignUnmatchedText({
    unmatchedTextId: recorded.unmatchedText.id,
    organization: acme,
    contactName: "Bob",
  });
  if (assigned.status !== "assigned") throw new Error(assigned.status);
  return assigned;
}

function textsTo(world: World, to: string, body?: string) {
  return world.sms.sent.filter((m) => m.to === to && (body === undefined || m.body === body));
}

afterEach(() => {
  vi.restoreAllMocks();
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
  it("keeps the follow-up open while Notion is down, and the sweep keeps triage's summary", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.triage.next = {
      triage: triageResult({ summary: "Domain renewal next week.", suggested_priority: "urgent" }),
      hasScope: false,
    };
    world.notion.failing = true;

    const first = await assignedText(world);
    await first.followUp();
    expect(world.notion.taskFor(first.ticket.id)).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.done).toBe(false);

    world.notion.failing = false;
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });
    expect(world.notion.taskFor(first.ticket.id)?.triageSummary).toBe("Domain renewal next week.");
    expect(world.store.followUps.get(first.ticket.id)?.done).toBe(true);
    expect(world.triage.requests).toHaveLength(1);
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);
  });

  it("gives a resumed Notion task the saved triage summary without triaging again", async () => {
    const world = setup();
    const first = await assignedText(world);
    // As if triage ran and was saved, then the request died before the task.
    world.store.followUps.get(first.ticket.id)!.triage = { summary: "saved summary", flags: ["⚠ urgent"] };
    world.store.tickets.get(first.ticket.id)!.aiTriagedAt = "2026-12-02T16:00:00.000Z";

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.notion.taskFor(first.ticket.id)?.triageSummary).toBe("saved summary");
    expect(world.triage.requests).toEqual([]);
  });

  it("saves triage's result before marking the Ticket triaged, so a failed save never loses it", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.triage.next = {
      triage: triageResult({ summary: "Domain renewal next week.", suggested_priority: "urgent" }),
      hasScope: false,
    };
    vi.spyOn(world.store, "saveTicketFollowUpTriage").mockRejectedValueOnce(new Error("db blip"));

    const first = await assignedText(world);
    await first.followUp();

    // The save failed: the Ticket isn't marked triaged with nothing saved.
    expect(world.store.tickets.get(first.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.triage).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.done).toBe(false);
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
});
