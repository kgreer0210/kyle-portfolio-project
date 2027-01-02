import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeskTicket, TicketPatch } from "@/lib/ticketDesk/ports";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { created, createTestDesk, testAdminEmail, testBusinessNumber, triageResult } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization(acme);
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.triage.next = {
    triage: triageResult({ suggested_priority: "urgent", suggested_category: "website", category_confidence: "high" }),
    hasScope: false,
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return world;
}

type World = ReturnType<typeof setup>;
type Opened = { ticket: DeskTicket; followUp: () => Promise<void> };

async function openPortal(world: World): Promise<Opened> {
  return created(
    await world.desk.createPortalTicket({
      organization: acme,
      author: { id: "user-1", email: "jane@acme.example" },
      title: "Form",
      description: "The form is broken.",
    }),
  );
}

async function openLogged(world: World): Promise<Opened> {
  return world.desk.createLoggedTicket({
    organization: acme,
    loggedBy: kyle,
    title: "Form",
    sharedText: "The form is broken.",
  });
}

async function openConverted(world: World): Promise<Opened> {
  await world.desk.receiveClientText({
    from: janePhone,
    to: testBusinessNumber,
    body: "the form is broken",
    providerMessageId: "SMedit1",
    mediaCount: 0,
  });
  const pendingGroupId = world.store.conversationFor("org-1")[0]?.pendingGroupId;
  if (!pendingGroupId) throw new Error("no pending group");
  const result = await world.desk.convertPendingTexts({
    organizationId: "org-1",
    pendingGroupId,
    title: null,
    actor: kyle,
  });
  if (result.status !== "converted") throw new Error(result.status);
  return result;
}

async function openAssignment(world: World): Promise<Opened> {
  const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
  world.store.seedTicketFollowUp(ticket.id);
  return { ticket, followUp: () => sweep(world) };
}

async function sweep(world: World) {
  world.store.expireFollowUpClaims();
  await world.desk.resumeUnfinishedFollowUps();
}

/** Kyle edits the Ticket on the admin screen while the model is thinking. */
function editDuringTriage(world: World, edit: TicketPatch) {
  const analyze = world.triage.analyze.bind(world.triage);
  vi.spyOn(world.triage, "analyze").mockImplementationOnce(async (request) => {
    await world.store.updateTicket(request.ticket.id, edit);
    return analyze(request);
  });
}

function triageNote(world: World, ticketId: string) {
  const notes = world.store.messagesFor(ticketId).filter((message) => message.body.startsWith("AI TRIAGE"));
  expect(notes).toHaveLength(1);
  expect(notes[0].visibility).toBe("internal");
  return notes[0].body;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([
  ["a Portal Ticket", openPortal],
  ["a Logged ticket", openLogged],
  ["a converted Ticket", openConverted],
  ["an older assignment's Ticket", openAssignment],
])("ticket desk: triage of %s", (_name, open) => {
  it("applies its priority and category when Kyle changed neither", async () => {
    const world = setup();
    const { ticket, followUp } = await open(world);
    await followUp();
    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "urgent",
      category: "website",
      aiTriagedAt: expect.any(String),
    });
  });

  it("keeps the priority Kyle set while it ran, and still fills the category", async () => {
    const world = setup();
    const { ticket, followUp } = await open(world);
    editDuringTriage(world, { priority: "low" });
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "low",
      category: "website",
      aiTriagedAt: expect.any(String),
    });
    expect(triageNote(world, ticket.id)).toContain("Priority: Low");
  });

  it("keeps the category Kyle set while it ran, and still raises the priority", async () => {
    const world = setup();
    const { ticket, followUp } = await open(world);
    editDuringTriage(world, { category: "hosting" });
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "urgent",
      category: "hosting",
      aiTriagedAt: expect.any(String),
    });
    expect(triageNote(world, ticket.id)).toContain("Category: Hosting");
  });
});

describe("ticket desk: Kyle's edits around triage", () => {
  it("keeps an edit made before triage started, and leaves its flag off the Relay alert", async () => {
    const world = setup();
    const { ticket, followUp } = await openPortal(world);
    await world.store.updateTicket(ticket.id, { priority: "high", category: "billing" });
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({ priority: "high", category: "billing" });
    expect(world.sms.sent).toHaveLength(1);
    expect(world.sms.sent[0].body).not.toContain("urgent");
  });

  it.each([
    ["a converted Ticket", openConverted],
    ["an older assignment's Ticket", openAssignment],
  ])("keeps what Kyle set on %s before a resume triages it", async (_name, open) => {
    const world = setup();
    const { ticket, followUp } = await open(world);
    world.triage.next = "failed";
    await followUp();
    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).toBeNull();

    await world.store.updateTicket(ticket.id, { priority: "low", category: "hosting" });
    world.triage.next = {
      triage: triageResult({ suggested_priority: "urgent", suggested_category: "website", category_confidence: "high" }),
      hasScope: false,
    };
    await sweep(world);

    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "low",
      category: "hosting",
      aiTriagedAt: expect.any(String),
    });
    expect(world.store.followUps.get(ticket.id)).toMatchObject({ done: true, triage: { flags: [] } });
  });

  it("keeps an edit that lands just before triage's result is written", async () => {
    const world = setup();
    const { ticket, followUp } = await openConverted(world);
    const save = world.store.saveTicketFollowUpTriage.bind(world.store);
    // The follow-up's copy is saved between triage's decision and its write.
    vi.spyOn(world.store, "saveTicketFollowUpTriage").mockImplementationOnce(async (ticketId, triage) => {
      await save(ticketId, triage);
      await world.store.updateTicket(ticketId, { priority: "low", category: "hosting" });
    });
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "low",
      category: "hosting",
      aiTriagedAt: expect.any(String),
    });
    const note = triageNote(world, ticket.id);
    expect(note).toContain("Priority: Low");
    expect(note).toContain("Category: Hosting");
    expect(world.store.followUps.get(ticket.id)).toMatchObject({ done: true, triage: { flags: [] } });
  });

  it("is not put off by an unrelated change to the Ticket", async () => {
    const world = setup();
    const { ticket, followUp } = await openConverted(world);
    const save = world.store.saveTicketFollowUpTriage.bind(world.store);
    vi.spyOn(world.store, "saveTicketFollowUpTriage").mockImplementation(async (ticketId, triage) => {
      await save(ticketId, triage);
      await world.store.updateTicket(ticketId, { lastActivityAt: "2026-12-02T15:01:00.000Z" });
    });
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({ priority: "urgent", category: "website" });
  });

  it("gives up without overwriting Kyle when his edits keep landing before the write", async () => {
    const world = setup();
    const { ticket, followUp } = await openConverted(world);
    const save = world.store.saveTicketFollowUpTriage.bind(world.store);
    let flip = false;
    const spy = vi.spyOn(world.store, "saveTicketFollowUpTriage").mockImplementation(async (ticketId, triage) => {
      await save(ticketId, triage);
      flip = !flip;
      await world.store.updateTicket(ticketId, { category: flip ? "hosting" : "billing" });
    });
    await followUp();

    expect(world.store.tickets.get(ticket.id)).toMatchObject({ priority: "normal", aiTriagedAt: null });
    expect(world.store.messagesFor(ticket.id)).toEqual([]);
    expect(world.store.followUps.get(ticket.id)?.done).toBe(false);

    const kept = world.store.tickets.get(ticket.id)?.category;
    spy.mockRestore();
    await sweep(world);
    expect(world.store.tickets.get(ticket.id)).toMatchObject({
      priority: "urgent",
      category: kept,
      aiTriagedAt: expect.any(String),
    });
  });
});

describe("Supabase ticket store: updateTicket fenced on triage fields", () => {
  type StoreClient = Parameters<typeof createSupabaseTicketStore>[0];

  function storeWith(data: unknown) {
    const record: Array<[string, unknown[]]> = [];
    const query: Record<string, unknown> = {};
    for (const method of ["update", "select", "eq", "is"]) {
      query[method] = (...args: unknown[]) => {
        record.push([method, args]);
        return query;
      };
    }
    query.maybeSingle = async () => ({ data, error: null });
    const from = vi.fn(() => query);
    return { store: createSupabaseTicketStore({ from } as unknown as StoreClient), from, record };
  }

  const at = "2026-12-02T15:00:00.000Z";

  it("writes only while the priority is unchanged and the category is still blank", async () => {
    const { store, from, record } = storeWith({ id: "t1" });
    const saved = await store.updateTicket(
      "t1",
      { priority: "high", category: "website", aiTriagedAt: at },
      { expectedTriageFields: { priority: "normal", category: null } },
    );

    expect(saved).toBe(true);
    expect(from).toHaveBeenCalledWith("tickets");
    expect(record).toEqual([
      ["update", [{ priority: "high", category: "website", ai_triaged_at: at }]],
      ["eq", ["id", "t1"]],
      ["eq", ["priority", "normal"]],
      ["is", ["category", null]],
      ["select", ["id"]],
    ]);
  });

  it("compares a category already set, and reports a write that matched nothing", async () => {
    const { store, record } = storeWith(null);
    const saved = await store.updateTicket(
      "t1",
      { aiTriagedAt: at },
      { expectedTriageFields: { priority: "low", category: "hosting" } },
    );

    expect(saved).toBe(false);
    expect(record).toContainEqual(["eq", ["priority", "low"]]);
    expect(record).toContainEqual(["eq", ["category", "hosting"]]);
  });
});
