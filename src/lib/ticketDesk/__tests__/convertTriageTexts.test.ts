import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateText = vi.hoisted(() => vi.fn());

vi.mock("ai", () => ({
  generateText,
  Output: { object: (options: unknown) => options },
}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => "model" }),
}));

import { createTicketDesk } from "@/lib/ticketDesk/desk";
import { createOpenRouterTriage, createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { createTestDesk, testAdminEmail, testBusinessNumber, triageResult } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };

/** A model whose summary is the description it was shown. */
async function echoDescription({ prompt }: { prompt: string }) {
  const description = prompt.split("\nDescription:\n")[1];
  return { output: triageResult({ summary: description }) };
}

/** The fakes, with the production triage adapter over a mocked model call. */
function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan" });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return { ...world, desk: createTicketDesk({ ...world, triage: createOpenRouterTriage() }) };
}

type World = ReturnType<typeof setup>;

let sid = 0;
function text(body: string, from = janePhone) {
  sid += 1;
  return { from, to: testBusinessNumber, body, providerMessageId: `SMgroup${sid}`, mediaCount: 0 };
}

function pendingGroupOf(world: World): string {
  const group = world.store.conversationFor("org-1").findLast((message) => message.pendingGroupId)?.pendingGroupId;
  if (!group) throw new Error("no pending group");
  return group;
}

async function convert(world: World, pendingGroupId = pendingGroupOf(world)) {
  const result = await world.desk.convertPendingTexts({
    organizationId: "org-1",
    pendingGroupId,
    title: null,
    actor: kyle,
  });
  if (result.status !== "converted") throw new Error(result.status);
  return result;
}

beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  generateText.mockReset();
  generateText.mockImplementation(echoDescription);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ticket desk: triage of a converted Ticket", () => {
  it("reads every text of the Pending group, oldest first, so the Notion summary has the substance", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("hey Kyle"));
    await world.desk.receiveClientText(text("the contact form is broken\nno emails since Monday"));
    await world.desk.receiveClientText(text("can you look today?"));
    const { ticket, followUp } = await convert(world);

    await followUp();

    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe(
      "hey Kyle\n\nthe contact form is broken\nno emails since Monday\n\ncan you look today?",
    );
    // The Ticket itself still opens with the first text.
    expect(world.store.tickets.get(ticket.id)?.description).toBe("hey Kyle");
  });

  it("reads an assigned Unmatched text in the order it was received", async () => {
    const world = setup();
    world.clock.set("2026-12-02T10:00:00.000Z");
    const unknown = await world.desk.receiveClientText(text("this is Bob", "+14785550999"));
    if (unknown.status !== "unmatched") throw new Error(unknown.status);
    world.clock.set("2026-12-02T11:00:00.000Z");
    await world.desk.receiveClientText(text("the form is down"));
    world.clock.set("2026-12-02T11:30:00.000Z");
    await world.desk.assignUnmatchedText({
      unmatchedTextId: unknown.unmatchedText.id,
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      contactName: "Bob",
    });
    const { ticket, followUp } = await convert(world);

    await followUp();

    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe("this is Bob\n\nthe form is down");
  });

  it("leaves out other groups, Kyle's replies and texts that came after the Convert", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("an older question"));
    const olderGroup = pendingGroupOf(world);
    await world.desk.dismissPendingTexts({ organizationId: "org-1", pendingGroupId: olderGroup });
    await world.desk.receiveClientText(text("hey Kyle"));
    await world.desk.receiveClientText(text("the form is broken"));
    await world.desk.replyInConversation({
      organizationId: "org-1",
      author: kyle,
      body: "On it",
      requestId: "00000000-0000-4000-8000-000000000001",
    });
    const { ticket, followUp } = await convert(world);
    await world.desk.receiveClientText(text("a later text"));
    await world.desk.attachPendingTexts({ organizationId: "org-1", pendingGroupId: olderGroup, ticketId: ticket.id });
    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "Looking now",
      channel: "portal",
      visibility: "public",
    });

    await followUp();

    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe("hey Kyle\n\nthe form is broken");
  });

  it("reads every text again when the daily sweep retries a failed triage", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    generateText.mockRejectedValueOnce(new Error("OpenRouter is down"));
    await world.desk.receiveClientText(text("hey Kyle"));
    await world.desk.receiveClientText(text("the form is broken"));
    const { ticket, followUp } = await convert(world);
    await followUp();

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();

    expect(world.store.followUps.get(ticket.id)?.triage?.summary).toBe("hey Kyle\n\nthe form is broken");
  });

  it("reads a single text as it is", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("the form is broken"));
    const { ticket, followUp } = await convert(world);

    await followUp();

    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe("the form is broken");
  });

  it("keeps the follow-up open, and still makes the Notion task, when the texts can't be read", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await world.desk.receiveClientText(text("hey Kyle"));
    await world.desk.receiveClientText(text("the form is broken"));
    const { ticket, followUp } = await convert(world);
    vi.spyOn(world.store, "listConvertedTexts").mockRejectedValueOnce(new Error("db blip"));

    await followUp();
    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(false);
    expect(world.notion.taskFor(ticket.id)).not.toBeNull();

    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.followUps.get(ticket.id)).toMatchObject({
      done: true,
      triage: { summary: "hey Kyle\n\nthe form is broken" },
    });
  });

  it("reads the Ticket's description for an older assignment's follow-up", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
      title: "Domain",
      description: "our domain renews next week",
      aiTriagedAt: null,
    });
    world.store.seedTicketFollowUp(ticket.id);

    await world.desk.resumeUnfinishedFollowUps();

    expect(world.notion.taskFor(ticket.id)?.triageSummary).toBe("our domain renews next week");
  });
});

describe("Supabase ticket store: listConvertedTexts", () => {
  type StoreClient = Parameters<typeof createSupabaseTicketStore>[0];

  function storeWith(result: { data: unknown; error: unknown }) {
    const record: Array<[string, unknown[]]> = [];
    const query: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order"]) {
      query[method] = (...args: unknown[]) => {
        record.push([method, args]);
        return query;
      };
    }
    query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
    const from = vi.fn(() => query);
    return { store: createSupabaseTicketStore({ from } as unknown as StoreClient), from, record };
  }

  it("reads only the texts converted into the Ticket, in the order Convert moved them", async () => {
    const { store, from, record } = storeWith({ data: [{ body: "hey Kyle" }, { body: "broken" }], error: null });

    expect(await store.listConvertedTexts("t1")).toEqual(["hey Kyle", "broken"]);
    expect(from).toHaveBeenCalledWith("text_conversation_messages");
    expect(record).toEqual([
      ["select", ["body"]],
      ["eq", ["ticket_id", "t1"]],
      ["eq", ["pending_state", "converted"]],
      ["order", ["created_at", { ascending: true }]],
      ["order", ["id", { ascending: true }]],
    ]);
  });

  it("throws on an error, carrying no database message", async () => {
    const { store } = storeWith({ data: null, error: { message: "secret +14785550188", code: "XX000" } });
    await expect(store.listConvertedTexts("t1")).rejects.toThrow("list converted texts failed");
  });
});
