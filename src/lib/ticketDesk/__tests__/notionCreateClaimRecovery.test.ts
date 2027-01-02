import { afterEach, describe, expect, it, vi } from "vitest";
import { notionTaskUncertainNotice } from "@/lib/ticketDesk/desk";
import type { DeskConfig } from "@/lib/ticketDesk/ports";
import { created, createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup(config: Partial<DeskConfig> = {}) {
  const world = createTestDesk(config);
  world.store.addOrganization({ ...acme, notionClientPageId: "notion-client-acme" });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: janePhone });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
  world.store.seedTicketFollowUp(ticket.id);
  return { ...world, ticket };
}

type World = ReturnType<typeof setup>;

async function sweep(world: World) {
  world.store.expireFollowUpClaims();
  await world.desk.resumeUnfinishedFollowUps();
}

function pastLease(world: World) {
  world.clock.set("2026-12-02T15:11:00.000Z");
}

function notices(world: World) {
  return world.sms.sent.filter(
    (text) => text.to === testKylePhone && text.body === notionTaskUncertainNotice(world.ticket.number),
  );
}

function noticed(world: World) {
  return world.store.notionTaskCreates.get(world.ticket.id)?.uncertainAt ?? null;
}

function done(world: World) {
  return world.store.followUps.get(world.ticket.id)?.done;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: reading the Notion Client link fails before a create", () => {
  it("leaves no claim behind, so the next sweep creates the task", async () => {
    const world = setup();
    vi.spyOn(world.store, "getOrganizationNotionClient").mockRejectedValueOnce(new Error("db blip"));

    await sweep(world);
    expect(world.notion.tasks.size).toBe(0);
    expect(world.store.notionTaskCreates.has(world.ticket.id)).toBe(false);
    expect(done(world)).toBe(false);

    pastLease(world);
    await sweep(world);

    expect(world.notion.tasks.size).toBe(1);
    expect(world.notion.taskFor(world.ticket.id)?.clientPageId).toBe("notion-client-acme");
    expect(world.store.notionTasks.has(world.ticket.id)).toBe(true);
    expect(notices(world)).toEqual([]);
    expect(done(world)).toBe(true);
  });

  it("leaves no claim behind for a Portal Ticket either, and still alerts Kyle", async () => {
    const world = setup();
    vi.spyOn(world.store, "getOrganizationNotionClient").mockRejectedValueOnce(new Error("db blip"));
    const { ticket, followUp } = created(
      await world.desk.createPortalTicket({
        organization: acme,
        author: { id: "user-1", email: "jane@acme.example" },
        title: "Form",
        description: "The form is broken.",
      }),
    );

    await followUp();

    expect(world.store.notionTaskCreates.has(ticket.id)).toBe(false);
    expect(world.store.relayAlerts).toHaveLength(1);
  });
});

describe("ticket desk: the notice about a Notion create with an unknown outcome", () => {
  it.each([
    ["Twilio refuses it", (world: World, on: boolean) => (world.sms.failing = on)],
    ["the opt-out check fails", (world: World, on: boolean) => (world.store.failOptOutLookup = on)],
  ])("stays owed when %s after a timeout, and a later sweep sends it once", async (_case, fail) => {
    const world = setup();
    world.notion.timingOut = true;
    fail(world, true);

    await sweep(world);
    expect(notices(world)).toEqual([]);
    expect(noticed(world)).toBeNull();
    expect(done(world)).toBe(false);

    world.notion.timingOut = false;
    fail(world, false);
    pastLease(world);
    await sweep(world);
    await sweep(world);

    expect(notices(world)).toHaveLength(1);
    expect(noticed(world)).toBe(world.clock.now().toISOString());
    expect(world.notion.tasks.size).toBe(1);
    expect(done(world)).toBe(true);
  });

  it("stays owed when it fails for a claim whose request died", async () => {
    const world = setup();
    world.store.notionTaskCreates.set(world.ticket.id, {
      attemptedAt: "2026-12-02T14:00:00.000Z",
      taskId: null,
      uncertainAt: null,
    });
    world.sms.failing = true;

    await sweep(world);
    expect(noticed(world)).toBeNull();
    expect(done(world)).toBe(false);

    world.sms.failing = false;
    await sweep(world);
    expect(notices(world)).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(0);
    expect(done(world)).toBe(true);
  });

  it("is marked only once it has been sent", async () => {
    const world = setup();
    world.notion.timingOut = true;
    const markedWhileSending: Array<string | null> = [];
    world.sms.onSend = () => {
      markedWhileSending.push(noticed(world));
    };

    await sweep(world);

    expect(markedWhileSending).toEqual([null]);
    expect(noticed(world)).toBe(world.clock.now().toISOString());
    expect(done(world)).toBe(true);
  });

  it("is not sent again when its own send timed out (it may have arrived)", async () => {
    const world = setup();
    world.notion.timingOut = true;
    world.sms.timingOut = true;

    await sweep(world);
    world.sms.timingOut = false;
    pastLease(world);
    await sweep(world);

    expect(notices(world)).toHaveLength(1);
    expect(done(world)).toBe(true);
  });

  it.each<[string, () => Promise<World>]>([
    [
      "texting is disabled",
      async () => {
        const world = setup();
        world.sms.disabled = true;
        return world;
      },
    ],
    ["Kyle's phone isn't configured", async () => setup({ kylePersonalPhone: null })],
    [
      "Kyle's phone opted out",
      async () => {
        const world = setup();
        await world.store.recordTextKeywordConsent({
          phoneE164: testKylePhone,
          consent: false,
          keyword: "STOP",
          occurredAt: world.clock.now().toISOString(),
        });
        return world;
      },
    ],
  ])("stays owed without a text when %s and there is no fallback", async (_case, arrange) => {
    const world = await arrange();
    world.notion.timingOut = true;

    await sweep(world);

    expect(notices(world)).toEqual([]);
    expect(done(world)).toBe(false);
  });
});
