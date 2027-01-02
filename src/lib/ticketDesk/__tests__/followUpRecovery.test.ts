import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "@/lib/ticketDesk/desk";
import { createTestDesk, triageResult } from "@/lib/ticketDesk/testing";

const strangerPhone = "+14785550999";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Bob", phoneE164: strangerPhone });
  world.store.seedWebFormConsent(strangerPhone);
  return world;
}

type World = ReturnType<typeof setup>;

/**
 * A new Text Ticket whose follow-up (triage, the Notion task, the welcome
 * text) is still owed, as an assignment from before the Inbox left it.
 * Unmatched assignments no longer open Tickets; the follow-up machinery
 * stays for Tickets that owe one.
 */
function ticketOwingFollowUp(world: World) {
  const ticket = world.store.seedTextTicket({
    organizationId: "org-1",
    fromNumber: strangerPhone,
    title: "Separate thing: our domain renews next week",
    description: "Separate thing: our domain renews next week",
    aiTriagedAt: null,
  });
  world.store.seedTicketFollowUp(ticket.id, { welcomePhone: strangerPhone });
  return {
    ticket,
    /** The request's own run of the follow-up: the daily sweep claims and runs it. */
    followUp: async () => {
      await world.desk.resumeUnfinishedFollowUps();
    },
  };
}

function textsTo(world: World, to: string, body?: string) {
  return world.sms.sent.filter((m) => m.to === to && (body === undefined || m.body === body));
}

afterEach(() => {
  vi.restoreAllMocks();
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

    const first = ticketOwingFollowUp(world);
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
    const first = ticketOwingFollowUp(world);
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

    const first = ticketOwingFollowUp(world);
    await first.followUp();

    // The save failed: the Ticket isn't marked triaged with nothing saved.
    expect(world.store.tickets.get(first.ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.triage).toBeNull();
    expect(world.store.followUps.get(first.ticket.id)?.done).toBe(false);
  });

  it("keeps a follow-up open when the welcome text fails, and welcomes once on resume", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const owed = ticketOwingFollowUp(world);
    world.sms.failing = true;
    await owed.followUp();
    expect(world.store.followUps.get(owed.ticket.id)?.done).toBe(false);

    world.sms.failing = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);
    expect(world.store.followUps.get(owed.ticket.id)?.done).toBe(true);
  });
});
