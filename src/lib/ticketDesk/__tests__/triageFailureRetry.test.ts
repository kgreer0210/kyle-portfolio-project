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
import { createOpenRouterTriage } from "@/lib/ticketDesk/production";
import { created, createTestDesk, testAdminEmail, testBusinessNumber, triageResult } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

/** The fakes, with the production triage adapter over a mocked model call. */
function setup() {
  const world = createTestDesk();
  world.store.addOrganization(acme);
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  const triage = createOpenRouterTriage();
  return { ...world, triage, desk: createTicketDesk({ ...world, triage }) };
}

async function convertText(world: ReturnType<typeof setup>) {
  await world.desk.receiveClientText({
    from: janePhone,
    to: testBusinessNumber,
    body: "the form is broken",
    providerMessageId: "SMtriage1",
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

describe("ticket desk: OpenRouter triage off versus failed", () => {
  beforeEach(() => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    generateText.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["the model call fails", () => generateText.mockRejectedValueOnce(new Error("OpenRouter is down"))],
    [
      "the model returns an invalid priority",
      () => generateText.mockResolvedValueOnce({ output: { ...triageResult(), suggested_priority: "whenever" } }),
    ],
  ])("keeps a Convert follow-up open when %s, and the daily sweep triages it", async (_case, failOnce) => {
    const world = setup();
    failOnce();
    const { ticket, followUp } = await convertText(world);

    await followUp();
    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(false);

    generateText.mockResolvedValue({ output: triageResult({ summary: "Form fix." }) });
    world.store.expireFollowUpClaims();
    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });

    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).toEqual(expect.any(String));
    expect(world.store.followUps.get(ticket.id)).toMatchObject({
      done: true,
      triage: { summary: "Form fix." },
    });
    expect(world.store.messagesFor(ticket.id).map((message) => message.visibility)).toEqual(["internal"]);
    expect(world.notion.tasks.size).toBe(1);
  });

  it("closes a Convert follow-up when triage is off (no OpenRouter key)", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const world = setup();
    const { ticket, followUp } = await convertText(world);

    await followUp();

    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
    expect(generateText).not.toHaveBeenCalled();
  });

  it("still alerts Kyle and makes the Notion task when a Portal Ticket's triage fails", async () => {
    const world = setup();
    generateText.mockRejectedValue(new Error("OpenRouter is down"));
    const { ticket, followUp } = created(
      await world.desk.createPortalTicket({
        organization: acme,
        author: { id: "user-1", email: "jane@acme.example" },
        title: "Form",
        description: "The form is broken.",
      }),
    );

    await expect(followUp()).resolves.toBeUndefined();

    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).toBeNull();
    expect(world.store.relayAlerts).toHaveLength(1);
    expect(world.notion.taskFor(ticket.id)).toMatchObject({ triageSummary: null });
  });
});
