import { afterEach, describe, expect, it, vi } from "vitest";
import { createTicketDesk, notionTaskUncertainNotice } from "@/lib/ticketDesk/desk";
import type { DeskConfig, DeskTicket, TriageOutcome } from "@/lib/ticketDesk/ports";
import { created, createTestDesk, testAdminEmail, testKylePhone, triageResult } from "@/lib/ticketDesk/testing";

const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };
const urgent = { triage: triageResult({ suggested_priority: "urgent", summary: "The site is down." }), hasScope: false };

function setup(config: Partial<DeskConfig> = {}) {
  const world = createTestDesk(config);
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: "+14785550101" });
  world.triage.next = urgent;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  return world;
}

type World = ReturnType<typeof setup>;
type Opened = { ticket: DeskTicket; followUp: () => Promise<void> };

async function openPortal(world: World, files: File[] = []): Promise<Opened> {
  return created(
    await world.desk.createPortalTicket({
      organization: acme,
      author: { id: "user-1", email: "jane@acme.example" },
      title: "Form",
      description: "The form is broken.",
      files,
    }),
  );
}

async function openLogged(world: World): Promise<Opened> {
  return world.desk.createLoggedTicket({
    organization: acme,
    loggedBy: { id: "admin-1", email: testAdminEmail },
    title: "Form",
    sharedText: "The form is broken.",
  });
}

/** The next day's cron, long after every claim's lease ran out. */
async function sweep(world: World) {
  world.clock.set("2026-12-03T14:00:00.000Z");
  world.store.expireFollowUpClaims();
  return world.desk.resumeUnfinishedFollowUps();
}

const done = (world: World, ticket: DeskTicket) => world.store.followUps.get(ticket.id)?.done;
const saved = (world: World, ticket: DeskTicket) => world.store.tickets.get(ticket.id);
const notes = (world: World, ticket: DeskTicket) =>
  world.store.messagesFor(ticket.id).filter((message) => message.body.startsWith("AI TRIAGE"));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  ["a Portal Ticket", (world: World) => openPortal(world), 1],
  ["a Logged ticket", openLogged, 0],
])("ticket desk: the durable follow-up of %s", (_name, open, alerts) => {
  it("is recorded with the Ticket and closed once everything ran", async () => {
    const world = setup();
    const { ticket, followUp } = await open(world);
    expect(done(world, ticket)).toBe(false);

    await followUp();

    expect(done(world, ticket)).toBe(true);
    expect(world.notion.tasks.size).toBe(1);
    expect(world.sms.sent).toHaveLength(alerts);
    expect(await sweep(world)).toEqual({ resumed: 0, errors: 0 });
  });

  it("runs on the next sweep when the request died before it started", async () => {
    const world = setup();
    const { ticket } = await open(world);

    expect(await sweep(world)).toEqual({ resumed: 1, errors: 0 });

    expect(saved(world, ticket)).toMatchObject({ priority: "urgent", aiTriagedAt: expect.any(String) });
    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe("The site is down.");
    expect(world.sms.sent.map((text) => text.to)).toEqual(Array(alerts).fill(testKylePhone));
    expect(world.mailer.sent).toEqual([]);
    expect(done(world, ticket)).toBe(true);
  });

  it("is left for the sweep when its claim fails, and the Ticket is still created", async () => {
    const world = setup();
    world.store.failNextFollowUpClaim = true;
    const { ticket, followUp } = await open(world);

    await followUp();
    expect(world.notion.tasks.size).toBe(0);
    expect(world.sms.sent).toEqual([]);

    await sweep(world);
    expect(world.notion.tasks.size).toBe(1);
    expect(world.sms.sent).toHaveLength(alerts);
    expect(done(world, ticket)).toBe(true);
  });

  it("creates the Notion task on a later sweep after Notion refused it, with the saved summary", async () => {
    const world = setup();
    world.notion.failing = true;
    const { ticket, followUp } = await open(world);
    await followUp();
    expect(world.notion.tasks.size).toBe(0);
    expect(done(world, ticket)).toBe(false);

    world.notion.failing = false;
    world.triage.next = "failed";
    await sweep(world);
    await sweep(world);

    expect(world.notion.tasks.size).toBe(1);
    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe("The site is down.");
    expect(world.sms.sent).toHaveLength(alerts);
    expect(notes(world, ticket)).toHaveLength(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("triages again on a later sweep after triage failed, repeating nothing else", async () => {
    const world = setup();
    world.triage.next = "failed";
    const { ticket, followUp } = await open(world);
    await followUp();
    expect(world.notion.tasks.size).toBe(1);
    expect(world.sms.sent).toHaveLength(alerts);
    expect(done(world, ticket)).toBe(false);

    world.triage.next = urgent;
    await sweep(world);

    expect(saved(world, ticket)?.aiTriagedAt).toEqual(expect.any(String));
    expect(world.notion.tasks.size).toBe(1);
    expect(world.sms.sent).toHaveLength(alerts);
    expect(done(world, ticket)).toBe(true);
  });

  it("gives up on triage after 20 seconds, finishes the rest, and triages again later", async () => {
    const world = setup();
    let answerLate: (outcome: TriageOutcome) => void = () => {};
    let signal: AbortSignal | undefined;
    vi.spyOn(world.triage, "analyze").mockImplementationOnce((_request, abortSignal) => {
      signal = abortSignal;
      return new Promise<TriageOutcome>((resolve) => (answerLate = resolve));
    });
    const { ticket, followUp } = await open(world);

    vi.useFakeTimers();
    let finished = false;
    void followUp().then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(19_000);
    expect(finished).toBe(false);
    expect(world.notion.tasks.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(finished).toBe(true);
    expect(signal?.aborted).toBe(true);
    vi.useRealTimers();

    expect(world.notion.tasks.size).toBe(1);
    expect(world.sms.sent).toHaveLength(alerts);
    expect(done(world, ticket)).toBe(false);

    // An answer after the timeout is ignored.
    answerLate(urgent);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(saved(world, ticket)?.aiTriagedAt).toBeNull();

    await sweep(world);
    expect(saved(world, ticket)?.aiTriagedAt).toEqual(expect.any(String));
    expect(notes(world, ticket)).toHaveLength(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("triages with the client's billing arrangement on a resume", async () => {
    const world = setup();
    const { ticket } = await open(world);
    await sweep(world);
    expect(notes(world, ticket)[0]?.body).toContain("arrangement: Monthly plan");
  });

  it("resumes while Notion sync is off", async () => {
    const world = setup();
    const desk = createTicketDesk({
      ...world,
      notion: {
        createTask: async () => null,
        setTaskStatus: async () => {},
        getTaskStatus: async () => null,
      },
    });
    const { ticket } = await open(world);

    await desk.syncNotionTasks();
    await desk.resumeUnfinishedFollowUps();

    expect(saved(world, ticket)?.aiTriagedAt).toEqual(expect.any(String));
    expect(world.sms.sent).toHaveLength(alerts);
    expect(done(world, ticket)).toBe(true);
  });
});

describe("ticket desk: the Relay alert of a new Portal Ticket's follow-up", () => {
  it("is sent once on a later sweep after Twilio refused it, with the saved triage flags", async () => {
    const world = setup();
    const { ticket, followUp } = await openPortal(world);
    world.sms.failing = true;
    await followUp();
    expect(done(world, ticket)).toBe(false);

    world.sms.failing = false;
    world.triage.next = "failed";
    await sweep(world);
    await sweep(world);

    expect(world.sms.sent).toHaveLength(1);
    expect(world.sms.sent[0].body).toContain("Form: The form is broken.");
    expect(world.sms.sent[0].body).toContain("⚠ urgent");
    expect(done(world, ticket)).toBe(true);
  });

  it("is sent again later when it couldn't be logged", async () => {
    const world = setup();
    vi.spyOn(world.store, "startRelayAlert").mockRejectedValueOnce(new Error("db blip"));
    const { ticket, followUp } = await openPortal(world);
    await followUp();
    expect(world.sms.sent).toEqual([]);

    await sweep(world);
    expect(world.sms.sent).toHaveLength(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("is never sent twice after a timeout", async () => {
    const world = setup();
    world.sms.timingOut = true;
    world.notion.failing = true;
    const { ticket, followUp } = await openPortal(world);
    await followUp();
    expect(done(world, ticket)).toBe(false);

    world.sms.timingOut = false;
    world.notion.failing = false;
    await sweep(world);

    expect(world.sms.sent).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("is never sent twice when the request died while sending it", async () => {
    const world = setup();
    const { ticket, followUp } = await openPortal(world);
    world.sms.onSend = () => new Promise<void>(() => {});
    void followUp();
    await vi.waitFor(() => expect(world.store.relayAlerts).toHaveLength(1));

    world.sms.onSend = null;
    expect(await sweep(world)).toEqual({ resumed: 1, errors: 0 });

    expect(world.sms.sent).toEqual([]);
    expect(world.store.relayAlerts).toHaveLength(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("is never sent twice when recording that it was sent failed", async () => {
    const world = setup();
    vi.spyOn(world.store, "settleTicketFollowUpAlert").mockRejectedValueOnce(new Error("db blip"));
    const { ticket, followUp } = await openPortal(world);
    await followUp();
    expect(done(world, ticket)).toBe(false);

    await sweep(world);
    expect(world.sms.sent).toHaveLength(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("still goes out when what triage needs can't be read on a resume", async () => {
    const world = setup();
    const { ticket } = await openPortal(world);
    vi.spyOn(world.store, "getNewTicketTriageContext").mockRejectedValueOnce(new Error("db blip"));

    await sweep(world);
    expect(world.sms.sent).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
    expect(saved(world, ticket)?.aiTriagedAt).toBeNull();
    expect(done(world, ticket)).toBe(false);

    await sweep(world);
    expect(saved(world, ticket)?.aiTriagedAt).toEqual(expect.any(String));
    expect(world.sms.sent).toHaveLength(1);
    expect(done(world, ticket)).toBe(true);
  });

  it("runs once when the same follow-up is started twice at the same time", async () => {
    const world = setup();
    const { ticket, followUp } = await openPortal(world);
    await Promise.all([followUp(), followUp()]);
    expect(world.sms.sent).toHaveLength(1);
    expect(notes(world, ticket)).toHaveLength(1);
  });

  it("holds the follow-up open when Kyle's phone isn't configured and there is no fallback", async () => {
    const world = setup({ kylePersonalPhone: null });
    const { ticket, followUp } = await openPortal(world);
    await followUp();
    expect(done(world, ticket)).toBe(false);
  });

  it("triages with the Ticket's attachment names on a resume", async () => {
    const world = setup();
    const { ticket } = await openPortal(world, [new File(["x"], "shot.png", { type: "image/png" })]);
    await world.store.attachFiles({
      ticketId: ticket.id,
      organizationId: "org-1",
      uploadedBy: "user-1",
      visibility: "public",
      messageId: "later-reply",
      files: [new File(["x"], "later.png", { type: "image/png" })],
    });
    await sweep(world);
    expect(world.triage.requests.map((request) => request.attachmentNames)).toEqual([["shot.png"]]);
  });
});

describe("ticket desk: follow-ups around new Tickets", () => {
  it("retries the notice about a Logged ticket's unknown Notion create", async () => {
    const world = setup();
    world.notion.timingOut = true;
    world.sms.failing = true;
    const { ticket, followUp } = await openLogged(world);
    await followUp();

    world.notion.timingOut = false;
    world.sms.failing = false;
    await sweep(world);

    expect(world.sms.sent.map((text) => text.body)).toEqual([notionTaskUncertainNotice(ticket.number)]);
    expect(world.mailer.sent).toEqual([]);
    expect(done(world, ticket)).toBe(true);
  });

  it("owes nothing for a Ticket from before follow-ups were recorded", async () => {
    const world = setup();
    world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    expect(await sweep(world)).toEqual({ resumed: 0, errors: 0 });
    expect(world.notion.tasks.size).toBe(0);
  });

  it("stops starting follow-ups at the sweep's deadline when triages hang", async () => {
    const world = setup();
    for (let i = 0; i < 5; i += 1) await openPortal(world);
    const start = world.clock.now().getTime();
    let elapsed = 0;
    vi.spyOn(world.triage, "analyze").mockImplementation(() => {
      elapsed += 20_000;
      world.clock.set(new Date(start + elapsed).toISOString());
      return new Promise<TriageOutcome>(() => {});
    });

    vi.useFakeTimers();
    const swept = world.desk.resumeUnfinishedFollowUps({ deadline: start + 60_000 });
    await vi.advanceTimersByTimeAsync(100_000);

    expect(await swept).toEqual({ resumed: 3, errors: 0 });
    expect(world.sms.sent).toHaveLength(3);
  });
});
