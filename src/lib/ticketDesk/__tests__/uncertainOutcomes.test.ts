import { afterEach, describe, expect, it, vi } from "vitest";
import { notionTaskUncertainNotice, relayRejectionNotices } from "@/lib/ticketDesk/desk";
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

async function clientText(world: World, body: string, sid: string) {
  return world.desk.receiveClientText({ from: janePhone, body, providerMessageId: sid, mediaCount: 0 });
}

/** A Text Ticket, then a second text that joins it, then Kyle's `#new` (not followed up yet). */
async function splitTicket(world: World) {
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
  const split = await world.desk.receiveRelayReply({ body: "#new I'll handle it", providerMessageId: "SMkyle-split" });
  if (split.status !== "split") throw new Error(split.status);
  return split;
}

function toKyle(world: World) {
  return world.sms.sent.filter((m) => m.to === testKylePhone).map((m) => m.body);
}

function splitAlerts(world: World) {
  return toKyle(world).filter((body) => body.includes("Split from #"));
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
    const split = await splitTicket(world);
    vi.spyOn(world.store, "saveTicketNotionTask").mockRejectedValueOnce(new Error("db blip"));

    await split.followUp();
    expect(tasksFor(world, split.ticket.id)).toHaveLength(1);
    expect(world.store.notionTasks.get(split.ticket.id)).toBeUndefined();
    // Not done: the link is still owed.
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(false);

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(tasksFor(world, split.ticket.id)).toHaveLength(1);
    expect(world.store.notionTasks.get(split.ticket.id)?.taskId).toBe(world.notion.taskFor(split.ticket.id)?.taskId);
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(true);
  });

  it("never creates again when the link and the kept task ID both failed to save, and tells Kyle once", async () => {
    const world = setup();
    const split = await splitTicket(world);
    vi.spyOn(world.store, "saveTicketNotionTask").mockRejectedValueOnce(new Error("db blip"));
    vi.spyOn(world.store, "recordNotionTaskCreated").mockRejectedValueOnce(new Error("db blip"));

    await split.followUp();
    // A retry within the lease leaves it to the first request.
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(false);

    // Past the lease: unknown, so Kyle checks by hand.
    world.clock.set("2026-12-02T16:11:00.000Z");
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(tasksFor(world, split.ticket.id)).toHaveLength(1);
    expect(toKyle(world).filter((body) => body === notionTaskUncertainNotice(split.ticket.number))).toHaveLength(1);
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(true);
  });

  it("never creates again after a timeout (Notion may have made it), and tells Kyle once", async () => {
    const world = setup();
    const split = await splitTicket(world);
    world.notion.timingOut = true;

    await split.followUp();
    world.notion.timingOut = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(tasksFor(world, split.ticket.id)).toHaveLength(1);
    expect(toKyle(world).filter((body) => body === notionTaskUncertainNotice(split.ticket.number))).toHaveLength(1);
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(true);
  });

  it("retries a create Notion refused (nothing was made)", async () => {
    const world = setup();
    const split = await splitTicket(world);
    world.notion.failing = true;
    await split.followUp();
    expect(world.store.notionTaskCreates.has(split.ticket.id)).toBe(false);

    world.notion.failing = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(tasksFor(world, split.ticket.id)).toHaveLength(1);
    expect(world.store.notionTasks.has(split.ticket.id)).toBe(true);
  });
});

describe("ticket desk: a split alert whose outcome is unknown", () => {
  it("is never sent twice, and Kyle's plain reply isn't routed past it", async () => {
    const world = setup();
    const split = await splitTicket(world);
    // Twilio takes the alert, but the desk only sees a timeout.
    world.sms.timingOut = true;
    await split.followUp();
    world.sms.timingOut = false;
    expect(splitAlerts(world)).toHaveLength(1);

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.store.followUps.get(split.ticket.id)).toMatchObject({ kyleAlerted: true, done: true });

    // The alert may be on Kyle's phone: a plain reply asks for the number.
    const plain = await world.desk.receiveRelayReply({ body: "On it", providerMessageId: "SMkyle-plain" });
    expect(plain).toEqual({ status: "rejected", reason: "unconfirmed_alert" });
    expect(toKyle(world).at(-1)).toBe(relayRejectionNotices.unconfirmed_alert);
    const numbered = await world.desk.receiveRelayReply({
      body: `#${split.ticket.number} On it`,
      providerMessageId: "SMkyle-numbered",
    });
    expect(numbered).toMatchObject({ status: "relayed", ticket: { id: split.ticket.id } });
  });
});

describe("ticket desk: a Relay alert Twilio took but the desk couldn't record", () => {
  it("doesn't let Kyle's plain reply reach the older Ticket", async () => {
    const world = setup();
    const older = created(
      await world.desk.createPortalTicket({ organization: acme, author: client, title: "Older", description: "Older" }),
    );
    await older.followUp();
    world.clock.set("2026-12-02T15:05:00.000Z");
    const newer = created(
      await world.desk.createPortalTicket({ organization: acme, author: client, title: "Newer", description: "Newer" }),
    );
    vi.spyOn(world.store, "finishRelayAlert").mockRejectedValueOnce(new Error("db blip"));
    await newer.followUp();
    expect(toKyle(world).some((body) => body.includes("Newer"))).toBe(true);

    const reply = await world.desk.receiveRelayReply({ body: "On it", providerMessageId: "SMkyle-1" });

    expect(reply).toEqual({ status: "rejected", reason: "unconfirmed_alert" });
    expect(world.store.messagesFor(older.ticket.id).filter((m) => m.body === "On it")).toHaveLength(0);
  });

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

describe("ticket desk: an earlier Relay alert still pending behind a later sent one", () => {
  it("rejects Kyle's plain reply instead of posting it on the later client's Ticket", async () => {
    const world = setup();
    const globex = { id: "org-2", name: "Globex", billingType: "monthly_plan" as const };
    const globexClient = { id: "user-2", email: "sam@globex.example" };
    world.store.addOrganization({ ...globex, memberEmails: [globexClient.email] });

    const acmeTicket = created(
      await world.desk.createPortalTicket({ organization: acme, author: client, title: "Acme", description: "Acme" }),
    );
    // Twilio may have taken Acme's alert, but the desk only sees a timeout:
    // it stays pending.
    world.sms.timingOut = true;
    await acmeTicket.followUp();
    world.sms.timingOut = false;
    world.clock.set("2026-12-02T15:05:00.000Z");
    const globexTicket = created(
      await world.desk.createPortalTicket({
        organization: globex,
        author: globexClient,
        title: "Globex",
        description: "Globex",
      }),
    );
    await globexTicket.followUp();
    expect(toKyle(world).filter((body) => body.includes("Acme") || body.includes("Globex"))).toHaveLength(2);

    const plain = await world.desk.receiveRelayReply({ body: "On it", providerMessageId: "SMkyle-plain" });

    expect(plain).toEqual({ status: "rejected", reason: "unconfirmed_alert" });
    expect(toKyle(world).at(-1)).toBe(relayRejectionNotices.unconfirmed_alert);
    for (const ticket of [acmeTicket.ticket, globexTicket.ticket]) {
      expect(world.store.messagesFor(ticket.id).filter((m) => m.body === "On it")).toHaveLength(0);
    }

    // A numbered reply still goes to the Ticket Kyle names.
    const numbered = await world.desk.receiveRelayReply({
      body: `#${acmeTicket.ticket.number} On it`,
      providerMessageId: "SMkyle-numbered",
    });
    expect(numbered).toMatchObject({ status: "relayed", ticket: { id: acmeTicket.ticket.id } });
    expect(world.store.messagesFor(acmeTicket.ticket.id).filter((m) => m.body === "On it")).toHaveLength(1);
    expect(world.store.messagesFor(globexTicket.ticket.id).filter((m) => m.body === "On it")).toHaveLength(0);
  });
});

describe("ticket desk: a send another request already started", () => {
  it("leaves the follow-up open, and the next resume tells Kyle instead of resending", async () => {
    const world = setup();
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
    // Another request started the reply first (and then died).
    const start = world.store.startTicketFollowUpSend.bind(world.store);
    vi.spyOn(world.store, "startTicketFollowUpSend").mockImplementationOnce(async (ticketId, send) => {
      await start(ticketId, send);
      return false;
    });

    const split = await world.desk.receiveRelayReply({ body: "#new I'll handle it", providerMessageId: "SMkyle-s" });
    if (split.status !== "split") throw new Error(split.status);
    await split.followUp();
    expect(world.sms.sent.filter((m) => m.to === janePhone && m.body.includes("I'll handle it"))).toHaveLength(0);
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(false);

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.sms.sent.filter((m) => m.to === janePhone && m.body.includes("I'll handle it"))).toHaveLength(0);
    expect(toKyle(world).some((body) => body.startsWith(`Check #${split.ticket.number}`))).toBe(true);
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(true);
  });

  it("does the same for Kyle's confirming alert", async () => {
    const world = setup();
    const split = await splitTicket(world);
    const start = world.store.startTicketFollowUpSend.bind(world.store);
    vi.spyOn(world.store, "startTicketFollowUpSend").mockImplementation(async (ticketId, send) => {
      const started = await start(ticketId, send);
      return send === "kyle_alert" ? false : started;
    });

    await split.followUp();
    expect(splitAlerts(world)).toHaveLength(0);
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(false);
  });
});

describe("ticket desk: a failed triage save", () => {
  it("keeps the follow-up open, so a resume triages the Ticket", async () => {
    const world = setup();
    world.triage.next = { triage: triageResult({ suggested_priority: "urgent" }), hasScope: false };
    const split = await splitTicket(world);
    vi.spyOn(world.store, "saveTicketFollowUpTriage").mockRejectedValueOnce(new Error("db blip"));

    await split.followUp();
    expect(world.store.tickets.get(split.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(false);

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.tickets.get(split.ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(true);
    expect(splitAlerts(world)).toHaveLength(1);
  });

  it("closes the follow-up when triage is off (nothing to retry)", async () => {
    const world = setup();
    world.triage.next = null;
    const split = await splitTicket(world);
    await split.followUp();
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(true);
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
    const split = await splitTicket(world);
    world.store.expireFollowUpClaims();

    const late = await world.desk.resumeUnfinishedFollowUps({ deadline: world.clock.now().getTime() });
    expect(late).toEqual({ resumed: 0, errors: 0 });
    expect(world.store.followUps.get(split.ticket.id)?.done).toBe(false);

    const inTime = await world.desk.resumeUnfinishedFollowUps({ deadline: world.clock.now().getTime() + 1000 });
    expect(inTime).toEqual({ resumed: 1, errors: 0 });
  });
});
