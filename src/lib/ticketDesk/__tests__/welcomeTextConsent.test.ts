import { afterEach, describe, expect, it, vi } from "vitest";
import { doneText, WELCOME_TEXT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const strangerPhone = "+14785550999";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };
const kyle = { id: "admin-1", email: testAdminEmail };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

type World = ReturnType<typeof setup>;

let sid = 0;
function text(body: string, from = janePhone) {
  sid += 1;
  return { from, body, providerMessageId: `SMconsent${sid}`, mediaCount: 0 };
}

function clientTexts(world: World) {
  return world.sms.sent.filter((message) => message.to !== testKylePhone).map(({ to, body }) => ({ to, body }));
}

async function receiveUnmatched(world: World) {
  const result = await world.desk.receiveClientText(text("Hi, it's Bob from Acme", strangerPhone));
  if (result.status !== "unmatched") throw new Error(`expected an Unmatched text, got ${result.status}`);
  return { unmatchedTextId: result.unmatchedText.id, organization: acme, contactName: "Bob" };
}

function ticketOwingWelcome(world: World) {
  const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone, aiTriagedAt: null });
  world.store.seedTicketFollowUp(ticket.id, { welcomePhone: janePhone });
  return ticket;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: the welcome text needs recorded SMS consent", () => {
  it("sends and records nothing for a number with no consent", async () => {
    const world = setup();

    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "no_consent" });
    expect(await world.desk.resendWelcomeText(janePhone)).toEqual({ status: "no_consent" });

    expect(clientTexts(world)).toEqual([]);
    expect(world.store.welcomeTexts.size).toBe(0);
  });

  it("treats an unchecked /sms form, HELP and an ordinary text as no consent", async () => {
    const world = setup();
    world.store.seedWebFormConsent(janePhone, false);
    world.store.seedWebFormConsent(strangerPhone, true);
    await world.desk.receiveClientText(text("HELP"));
    await world.desk.receiveClientText(text("Yes"));

    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "no_consent" });
    expect(clientTexts(world)).toEqual([]);
  });

  it("welcomes a number that checked the /sms form, even if a later form was unchecked", async () => {
    const world = setup();
    world.store.seedWebFormConsent(janePhone, true);
    world.store.seedWebFormConsent(janePhone, false);

    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "sent" });
    expect(clientTexts(world)).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);
  });

  it("welcomes a number that texted START", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("START"));

    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "sent" });
  });

  it("lets Kyle send the skipped welcome once the client opts in, and counts it as sent", async () => {
    const world = setup();
    await world.desk.welcomeContactNumber(janePhone);

    world.store.seedWebFormConsent(janePhone);
    expect(await world.desk.resendWelcomeText(janePhone)).toEqual({ status: "sent" });
    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "already_sent" });
    expect(clientTexts(world)).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);
  });

  it("keeps a STOP in force over a checked form until START", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("STOP"));
    world.store.seedWebFormConsent(janePhone);

    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "opted_out" });
    expect(await world.desk.resendWelcomeText(janePhone)).toEqual({ status: "opted_out" });
    expect(clientTexts(world)).toEqual([]);

    world.clock.set("2026-12-02T15:05:00.000Z");
    await world.desk.receiveClientText(text("START"));
    expect(await world.desk.resendWelcomeText(janePhone)).toEqual({ status: "sent" });
  });

  it("still reports texting off for a number saved that way", async () => {
    const world = setup();
    world.store.addContactPhone({
      organizationId: "org-1",
      contactName: "Bob",
      phoneE164: strangerPhone,
      textingEnabled: false,
    });

    expect(await world.desk.resendWelcomeText(strangerPhone)).toEqual({ status: "texting_off" });
    world.store.seedWebFormConsent(strangerPhone);
    expect(await world.desk.welcomeContactNumber(strangerPhone)).toEqual({ status: "texting_off" });
    expect(clientTexts(world)).toEqual([]);
  });

  it("sends nothing when the consent lookup fails", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.store.seedWebFormConsent(janePhone);
    world.store.failConsentLookup = true;

    expect(await world.desk.welcomeContactNumber(janePhone)).toEqual({ status: "not_sent", failed: true });
    expect(await world.desk.resendWelcomeText(janePhone)).toEqual({ status: "not_sent", failed: true });
    expect(clientTexts(world)).toEqual([]);
    expect(world.store.welcomeTexts.size).toBe(0);
  });
});

describe("ticket desk: Unmatched assignments and older follow-ups", () => {
  it("assigns without a welcome when the number has no consent, and doesn't call it a failure", async () => {
    const world = setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const input = await receiveUnmatched(world);

    const result = await world.desk.assignUnmatchedText(input);
    if (result.status !== "assigned") throw new Error(result.status);
    await result.followUp();
    const again = await world.desk.assignUnmatchedText(input);
    if (again.status === "already_resolved") await again.followUp?.();

    expect(world.store.conversationFor("org-1")).toHaveLength(1);
    expect(clientTexts(world)).toEqual([]);
    expect(world.store.welcomeTexts.size).toBe(0);
    expect(errors).not.toHaveBeenCalled();
  });

  it("welcomes an assigned number that had opted in", async () => {
    const world = setup();
    world.store.seedWebFormConsent(strangerPhone);
    const result = await world.desk.assignUnmatchedText(await receiveUnmatched(world));
    if (result.status !== "assigned") throw new Error(result.status);
    await result.followUp();

    expect(clientTexts(world)).toEqual([{ to: strangerPhone, body: WELCOME_TEXT }]);
  });

  it("finishes an older follow-up whose welcome is skipped for lack of consent", async () => {
    const world = setup();
    const ticket = ticketOwingWelcome(world);

    expect(await world.desk.resumeUnfinishedFollowUps()).toEqual({ resumed: 1, errors: 0 });

    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
    expect(clientTexts(world)).toEqual([]);
    expect(world.store.welcomeTexts.size).toBe(0);
  });

  it("keeps an older follow-up open when the consent lookup fails", async () => {
    const world = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.store.seedWebFormConsent(janePhone);
    world.store.failConsentLookup = true;
    const ticket = ticketOwingWelcome(world);

    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(false);
    expect(clientTexts(world)).toEqual([]);

    world.store.failConsentLookup = false;
    world.store.expireFollowUpClaims();
    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
    expect(clientTexts(world)).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);
  });
});

describe("ticket desk: other texts don't need recorded consent", () => {
  it("still texts Kyle's replies and the Done notice", async () => {
    const world = setup();
    world.store.failConsentLookup = true;
    await world.desk.receiveClientText(text("is the site down?"));
    await world.desk.replyInConversation({
      organizationId: "org-1",
      author: kyle,
      body: "Checking now.",
      requestId: "00000000-0000-4000-8000-000000000001",
    });
    const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "Fixed.",
      channel: "portal",
      visibility: "public",
    });
    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(clientTexts(world).map((message) => message.body)).toEqual([
      "Checking now.",
      "Fixed.",
      doneText(ticket.number),
    ]);
  });
});
