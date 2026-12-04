import { afterEach, describe, expect, it, vi } from "vitest";
import { notionTaskUncertainNotice } from "@/lib/ticketDesk/desk";
import { providerOutcomeUncertain } from "@/lib/ticketDesk/rules";
import {
  createTestDesk,
  created,
  providerRefusal,
  providerTimeout,
  testKylePhone,
  triageResult,
} from "@/lib/ticketDesk/testing";

// Synthetic numbers and texts only.
const janePhone = "+14785550101";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };
const client = { id: "user-1", email: "jane@acme.example" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: [client.email] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: janePhone });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  return world;
}

type World = ReturnType<typeof setup>;

/** An Unmatched text assigned to Acme, its follow-up not run yet. */
async function assignedTicket(world: World) {
  const recorded = await world.desk.receiveClientText({
    from: "+14785550999",
    body: "Separate thing: our domain renews next week",
    providerMessageId: "SMstranger",
    mediaCount: 0,
  });
  if (recorded.status !== "unmatched") throw new Error(recorded.status);
  const assigned = await world.desk.assignUnmatchedText({
    unmatchedTextId: recorded.unmatchedText.id,
    organization: acme,
    contactName: "Bob",
  });
  if (assigned.status !== "assigned") throw new Error(assigned.status);
  return assigned;
}

function toKyle(world: World) {
  return world.sms.sent.filter((m) => m.to === testKylePhone).map((m) => m.body);
}

function tasksFor(world: World, ticketId: string) {
  return [...world.notion.tasks.values()].filter((task) => task.ticketId === ticketId);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("providerOutcomeUncertain", () => {
  it("treats only a provider's refusal as nothing done", () => {
    expect(providerOutcomeUncertain(providerRefusal("x"))).toBe(false);
    expect(providerOutcomeUncertain({ status: 400 })).toBe(false);
    expect(providerOutcomeUncertain({ status: 429 })).toBe(false);
    expect(providerOutcomeUncertain(providerTimeout())).toBe(true);
    expect(providerOutcomeUncertain(new TypeError("fetch failed"))).toBe(true);
    for (const status of [408, 500, 502, 504]) expect(providerOutcomeUncertain({ status })).toBe(true);
  });
});

describe("ticket desk: one Notion task per Ticket, even when Notion's answer is lost", () => {
  it("never creates a second task when saving the link failed; a later run links the first", async () => {
    const world = setup();
    const assigned = await assignedTicket(world);
    vi.spyOn(world.store, "saveTicketNotionTask").mockRejectedValueOnce(new Error("db blip"));

    await assigned.followUp();
    expect(tasksFor(world, assigned.ticket.id)).toHaveLength(1);
    expect(world.store.notionTasks.get(assigned.ticket.id)).toBeUndefined();
    // Not done: the link is still owed.
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(false);

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(tasksFor(world, assigned.ticket.id)).toHaveLength(1);
    expect(world.store.notionTasks.get(assigned.ticket.id)?.taskId).toBe(world.notion.taskFor(assigned.ticket.id)?.taskId);
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(true);
  });

  it("never creates again when the link and the kept task ID both failed to save, and tells Kyle once", async () => {
    const world = setup();
    const assigned = await assignedTicket(world);
    vi.spyOn(world.store, "saveTicketNotionTask").mockRejectedValueOnce(new Error("db blip"));
    vi.spyOn(world.store, "recordNotionTaskCreated").mockRejectedValueOnce(new Error("db blip"));

    await assigned.followUp();
    // A retry within the lease leaves it to the first request.
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(false);

    // Past the lease: unknown, so Kyle checks by hand.
    world.clock.set("2026-12-02T16:11:00.000Z");
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(tasksFor(world, assigned.ticket.id)).toHaveLength(1);
    expect(toKyle(world).filter((body) => body === notionTaskUncertainNotice(assigned.ticket.number))).toHaveLength(1);
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(true);
  });

  it("never creates again after a timeout (Notion may have made it), and tells Kyle once", async () => {
    const world = setup();
    const assigned = await assignedTicket(world);
    world.notion.timingOut = true;

    await assigned.followUp();
    world.notion.timingOut = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(tasksFor(world, assigned.ticket.id)).toHaveLength(1);
    expect(toKyle(world).filter((body) => body === notionTaskUncertainNotice(assigned.ticket.number))).toHaveLength(1);
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(true);
  });

  it("retries a create Notion refused (nothing was made)", async () => {
    const world = setup();
    const assigned = await assignedTicket(world);
    world.notion.failing = true;
    await assigned.followUp();
    expect(world.store.notionTaskCreates.has(assigned.ticket.id)).toBe(false);

    world.notion.failing = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(tasksFor(world, assigned.ticket.id)).toHaveLength(1);
    expect(world.store.notionTasks.has(assigned.ticket.id)).toBe(true);
  });
});

describe("ticket desk: a Relay alert the desk couldn't log", () => {
  it("sends nothing when the alert can't be logged first", async () => {
    const world = setup();
    vi.spyOn(world.store, "startRelayAlert").mockRejectedValueOnce(new Error("db blip"));
    const ticket = created(
      await world.desk.createPortalTicket({ organization: acme, author: client, title: "T", description: "T" }),
    );
    await ticket.followUp();
    expect(toKyle(world)).toEqual([]);
  });
});

describe("ticket desk: a failed triage save", () => {
  it("keeps the follow-up open, so a resume triages the Ticket", async () => {
    const world = setup();
    world.triage.next = { triage: triageResult({ suggested_priority: "urgent" }), hasScope: false };
    const assigned = await assignedTicket(world);
    vi.spyOn(world.store, "saveTicketFollowUpTriage").mockRejectedValueOnce(new Error("db blip"));

    await assigned.followUp();
    expect(world.store.tickets.get(assigned.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(false);

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.tickets.get(assigned.ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(true);
  });

  it("closes the follow-up when triage is off (nothing to retry)", async () => {
    const world = setup();
    world.triage.next = null;
    const assigned = await assignedTicket(world);
    await assigned.followUp();
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(true);
  });
});

describe("ticket desk: a Notion reset that times out", () => {
  it("keeps its claim, so a late PATCH can't undo Kyle's next Done", async () => {
    const world = setup();
    world.store.addOrganization({ ...acme, memberEmails: [client.email] });
    const { ticket, followUp } = created(
      await world.desk.createPortalTicket({ organization: acme, author: client, title: "Form", description: "Form" }),
    );
    await followUp();
    const taskId = world.notion.taskFor(ticket.id)!.taskId;
    world.notion.setStatusInNotion(taskId, "Done");
    await world.desk.syncNotionTasks();
    expect(world.store.tickets.get(ticket.id)?.status).toBe("done");

    // A client reply reopens it; the reset's PATCH times out but lands later.
    world.notion.timingOut = true;
    await world.desk.recordClientReply({ ticketId: ticket.id, author: client, body: "Broken again", channel: "portal" });
    world.notion.timingOut = false;

    // Kyle finishes the work as soon as the desk shows no reset pending.
    let kyleDone = false;
    const kyleFinishesOnceReset = () => {
      if (!kyleDone && world.store.notionTasks.get(ticket.id)?.resetPending === null) {
        world.notion.setStatusInNotion(taskId, "Done");
        kyleDone = true;
      }
    };
    await world.desk.syncNotionTasks();
    kyleFinishesOnceReset();
    // The timed-out PATCH lands.
    world.notion.deliverLateUpdates();
    world.store.expireNotionResetClaims();
    await world.desk.syncNotionTasks();
    kyleFinishesOnceReset();
    await world.desk.syncNotionTasks();

    expect(kyleDone).toBe(true);
    expect(world.notion.tasks.get(taskId)?.status).toBe("Done");
    expect(world.store.tickets.get(ticket.id)?.status).toBe("done");
  });
});

describe("ticket desk: the follow-up sweep's deadline", () => {
  it("starts no follow-up once the deadline has passed", async () => {
    const world = setup();
    const assigned = await assignedTicket(world);
    world.store.expireFollowUpClaims();

    const late = await world.desk.resumeUnfinishedFollowUps({ deadline: world.clock.now().getTime() });
    expect(late).toEqual({ resumed: 0, errors: 0 });
    expect(world.store.followUps.get(assigned.ticket.id)?.done).toBe(false);

    const inTime = await world.desk.resumeUnfinishedFollowUps({ deadline: world.clock.now().getTime() + 1000 });
    expect(inTime).toEqual({ resumed: 1, errors: 0 });
  });
});
