import { describe, expect, it } from "vitest";
import { createTestDesk, testAdminEmail, testKylePhone, triageResult } from "@/lib/ticketDesk/testing";

const client = { id: "user-1", email: "jane@acme.com" };
const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email],
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

function alertsToKyle(sms: { sent: Array<{ to: string; body: string }> }) {
  return sms.sent.filter((message) => message.to === testKylePhone).map((message) => message.body);
}

let replySid = 0;
function kyleText(body: string) {
  replySid += 1;
  return { body, providerMessageId: `SMkyle${replySid}` };
}

describe("ticket desk: Relay alerts", () => {
  it("alerts Kyle's phone about a new Portal Ticket, with its triage flags, and logs the alert", async () => {
    const { desk, store, sms, triage, clock, mailer } = setup();
    triage.next = {
      triage: triageResult({ suggested_priority: "urgent", likely_out_of_scope: true }),
      hasScope: true,
    };

    const { ticket, followUp } = await desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      author: client,
      title: "Swap the hero image",
      description: "can you swap the hero image?",
    });
    await followUp();

    expect(alertsToKyle(sms)).toEqual([
      `[#${ticket.number} Acme] Swap the hero image: can you swap the hero image?\n⚠ likely out of scope · ⚠ urgent`,
    ]);
    expect(store.relayAlerts).toEqual([
      {
        ticketId: ticket.id,
        messageId: null,
        body: alertsToKyle(sms)[0],
        sentAt: clock.now().toISOString(),
        providerMessageId: "SM1",
      },
    ]);
    // Kyle no longer gets Ticket emails.
    expect(mailer.sent).toEqual([]);
  });

  it("alerts on a new Text Ticket and each client message after it, with flags in the first alert only", async () => {
    const { desk, store, sms, triage } = setup();
    triage.next = { triage: triageResult({ missing_info: ["Which page?"] }), hasScope: false };

    const opened = await desk.receiveClientText({
      from: janePhone,
      body: "can you swap the hero image?",
      providerMessageId: "SMin1",
      mediaCount: 0,
    });
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    await opened.followUp();
    const n = opened.ticket.number;

    const joined = await desk.receiveClientText({
      from: janePhone,
      body: "the one on the home page",
      providerMessageId: "SMin2",
      mediaCount: 0,
    });
    if (joined.status !== "joined") throw new Error("expected the text to join");
    await desk.recordClientReply({
      ticketId: opened.ticket.id,
      author: client,
      body: "Replying from email too",
      channel: "email",
    });
    await desk.recordClientReply({
      ticketId: opened.ticket.id,
      author: client,
      body: "And from the portal",
      channel: "portal",
    });

    expect(alertsToKyle(sms)).toEqual([
      `[#${n} Acme] can you swap the hero image?\n⚠ missing info`,
      `[#${n} Acme] the one on the home page`,
      `[#${n} Acme] Replying from email too`,
      `[#${n} Acme] And from the portal`,
    ]);
    expect(store.relayAlerts.map((alert) => alert.messageId)).toEqual([
      null,
      joined.messageId,
      expect.any(String),
      expect.any(String),
    ]);
  });

  it("never alerts about a Logged ticket, on creation or on a client message", async () => {
    const { desk, store, sms } = setup();
    const { ticket, followUp } = await desk.createLoggedTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      loggedBy: kyle,
      title: "Swap the hero image",
      sharedText: "can you swap the hero image?",
    });
    await followUp();

    await desk.recordClientReply({
      ticketId: ticket.id,
      author: client,
      body: "A portal reply on a Logged ticket",
      channel: "portal",
    });

    expect(sms.sent).toEqual([]);
    expect(store.relayAlerts).toEqual([]);
    // So no Relay reply can ever reach it.
    expect(await desk.receiveRelayReply(kyleText(`#${ticket.number} hi`))).toEqual({
      status: "rejected",
      reason: "no_recent_alert",
    });
  });

  it("sends no alert when Kyle's phone isn't configured, and Kyle's own replies never alert him", async () => {
    const unconfigured = createTestDesk({ kylePersonalPhone: null });
    unconfigured.store.addOrganization({ id: "org-1", name: "Acme", memberEmails: [client.email] });
    const { followUp } = await unconfigured.desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: null },
      author: client,
      title: "Hi",
      description: "Hello",
    });
    await followUp();
    expect(unconfigured.sms.sent).toEqual([]);

    const { desk, store, sms } = setup();
    const seeded = store.seedTicket({ organizationId: "org-1" });
    await desk.recordKyleReply({
      ticketId: seeded.id,
      author: kyle,
      body: "On it",
      channel: "portal",
      visibility: "public",
    });
    expect(alertsToKyle(sms)).toEqual([]);
  });
});

function thread(world: ReturnType<typeof setup>, ticketId: string) {
  return world.store.messagesFor(ticketId).filter((message) => message.visibility === "public");
}


async function textTicket(world: ReturnType<typeof setup>, body: string, sid: string) {
  const result = await world.desk.receiveClientText({
    from: janePhone,
    body,
    providerMessageId: sid,
    mediaCount: 0,
  });
  if (result.status !== "opened" && result.status !== "joined") throw new Error(result.status);
  if (result.status === "opened") await result.followUp();
  return result.ticket;
}

async function portalTicket(world: ReturnType<typeof setup>, title: string) {
  const { ticket, followUp } = await world.desk.createPortalTicket({
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
    author: client,
    title,
    description: title,
  });
  await followUp();
  return ticket;
}

describe("ticket desk: Kyle's Relay replies", () => {
  it("delivers a plain reply to the Ticket in the latest alert, by text for a Text Ticket", async () => {
    const world = setup();
    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");

    const reply = kyleText("Sure, done by Friday");
    const result = await world.desk.receiveRelayReply(reply);

    expect(result).toMatchObject({ status: "relayed", ticket: { id: ticket.id } });
    expect(world.sms.sent.filter((m) => m.to === janePhone).map((m) => m.body)).toContain(
      "Sure, done by Friday",
    );
    expect(thread(world, ticket.id)).toEqual([
      expect.objectContaining({
        authorId: kyle.id,
        visibility: "public",
        channel: "text",
        isSystem: false,
        body: "Sure, done by Friday",
      }),
    ]);
    expect(world.mailer.sent).toEqual([]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({
        providerMessageId: reply.providerMessageId,
        outcome: "relayed",
        reason: null,
        ticketId: ticket.id,
        messageId: expect.any(String),
      }),
    ]);
  });

  it("emails the client contacts when the Ticket came from the portal", async () => {
    const world = setup();
    world.store.addOrganization({
      id: "org-1",
      name: "Acme",
      memberEmails: [client.email, "bob@acme.com"],
    });
    const ticket = await portalTicket(world, "Swap the hero image");

    await world.desk.receiveRelayReply(kyleText("On it"));

    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: [client.email, "bob@acme.com"], body: "On it", ticket: expect.objectContaining({ id: ticket.id }) }),
    ]);
    expect(world.sms.sent.filter((m) => m.to !== testKylePhone)).toEqual([]);
  });

  it("routes `#n` to that Ticket, even when a later alert was about another", async () => {
    const world = setup();
    const first = await portalTicket(world, "First request");
    const second = await portalTicket(world, "Second request");

    const result = await world.desk.receiveRelayReply(kyleText(`#${first.number} Looking at this one now`));

    expect(result).toMatchObject({ status: "relayed", ticket: { id: first.id } });
    expect(thread(world, first.id).map((m) => m.body)).toEqual(["Looking at this one now"]);
    expect(thread(world, second.id)).toEqual([]);
  });

  it("`#new` splits the client's latest text into a new Ticket, and replies on it", async () => {
    const world = setup();
    const original = await textTicket(world, "can you swap the hero image?", "SMin1");
    world.clock.set("2026-12-02T16:00:00.000Z");
    await textTicket(world, "Separate thing: our domain renews next week", "SMin2");

    const result = await world.desk.receiveRelayReply(kyleText("#new I'll handle the renewal"));

    if (result.status !== "split") throw new Error(`expected a split, got ${result.status}`);
    expect(result.ticket).toMatchObject({
      organizationId: "org-1",
      channel: "text",
      title: "Separate thing: our domain renews next week",
      description: "Separate thing: our domain renews next week",
    });
    expect(result.ticket.id).not.toBe(original.id);
    // Kyle's reply goes out on the new Ticket, to the client who texted.
    expect(thread(world, result.ticket.id)).toEqual([
      expect.objectContaining({ authorId: kyle.id, body: "I'll handle the renewal", visibility: "public" }),
    ]);
    expect(world.sms.sent.filter((m) => m.to === janePhone).at(-1)?.body).toBe(
      "I'll handle the renewal",
    );
    // Kyle is told the new number, and that alert is what plain replies answer next.
    expect(alertsToKyle(world.sms).at(-1)).toBe(
      `[#${result.ticket.number} Acme] Split from #${original.number}: Separate thing: our domain renews next week`,
    );
    // Later replies to the client about the new Ticket go to the same number.
    expect(await world.store.findTextNumberForTicket(result.ticket.id)).toBe(janePhone);
    // Both Tickets note the split internally.
    expect(world.store.messagesFor(original.id).at(-1)).toMatchObject({
      visibility: "internal",
      isSystem: true,
      body: `Split into #${result.ticket.number}.`,
    });
    // A plain reply now goes to the new Ticket.
    const next = await world.desk.receiveRelayReply(kyleText("Renewed."));
    expect(next).toMatchObject({ status: "relayed", ticket: { id: result.ticket.id } });
  });

  it("rejects and logs a reply when no alert was sent in the last 7 days", async () => {
    const world = setup();
    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");
    world.clock.set("2026-12-09T15:00:01.000Z"); // 7 days and a second later

    const plain = await world.desk.receiveRelayReply(kyleText("Done!"));
    const numbered = await world.desk.receiveRelayReply(kyleText(`#${ticket.number} Done!`));

    expect(plain).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(numbered).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(thread(world, ticket.id)).toEqual([]);
    expect(world.sms.sent.filter((m) => m.to === janePhone)).toHaveLength(1); // the acknowledgement
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "no_recent_alert", ticketId: null }),
      expect.objectContaining({ outcome: "rejected", reason: "no_recent_alert", ticketId: ticket.id }),
    ]);
  });

  it("rejects `#n` for a Ticket Kyle wasn't alerted about recently, and unknown numbers", async () => {
    const world = setup();
    const alerted = await portalTicket(world, "Alerted");
    const quiet = world.store.seedTicket({ organizationId: "org-1" });

    expect(await world.desk.receiveRelayReply(kyleText(`#${quiet.number} hi`))).toEqual({
      status: "rejected",
      reason: "no_recent_alert",
    });
    expect(await world.desk.receiveRelayReply(kyleText("#999 hi"))).toEqual({
      status: "rejected",
      reason: "unknown_ticket",
    });
    expect(await world.desk.receiveRelayReply(kyleText(`#${alerted.number}`))).toEqual({
      status: "rejected",
      reason: "empty",
    });
    expect(thread(world, quiet.id)).toEqual([]);
  });

  it("ignores a retried webhook for the same reply", async () => {
    const world = setup();
    const ticket = await portalTicket(world, "Swap the hero image");
    const reply = kyleText("On it");

    await world.desk.receiveRelayReply(reply);
    const retry = await world.desk.receiveRelayReply(reply);

    expect(retry).toEqual({ status: "duplicate" });
    expect(thread(world, ticket.id)).toHaveLength(1);
  });
});

describe("ticket desk: Kyle's personal number", () => {
  it("never opens or joins a client Ticket, even if saved as a client contact", async () => {
    const world = setup();
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Kyle", phoneE164: testKylePhone });

    const result = await world.desk.receiveClientText({
      from: testKylePhone,
      body: "Testing",
      providerMessageId: "SMself",
      mediaCount: 0,
    });

    expect(result).toEqual({ status: "personal_number" });
    expect(world.store.tickets.size).toBe(0);
    expect(world.sms.sent).toEqual([]);
  });
});

describe("ticket desk: carrier keywords from Kyle's phone", () => {
  it("treats Kyle's STOP as an opt-out, never as a reply to a client", async () => {
    const world = setup();
    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");
    const textsToJane = () => world.sms.sent.filter((m) => m.to === janePhone);
    const before = textsToJane().length;

    const result = await world.desk.receiveRelayReply(kyleText("STOP"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "stop" });
    expect(thread(world, ticket.id)).toEqual([]);
    expect(textsToJane()).toHaveLength(before);
    expect(await world.store.isTextOptedOut(testKylePhone)).toBe(true);
  });

  it("stops Kyle's Relay alerts after his STOP, until his START", async () => {
    const world = setup();
    await world.desk.receiveRelayReply(kyleText("STOP"));

    await textTicket(world, "can you swap the hero image?", "SMin1");
    expect(alertsToKyle(world.sms)).toEqual([]);

    world.clock.set("2026-12-02T15:05:00.000Z");
    await world.desk.receiveRelayReply(kyleText("START"));
    expect(world.store.smsConsents.map((row) => [row.phoneE164, row.consent])).toEqual([
      [testKylePhone, false],
      [testKylePhone, true],
    ]);
    await world.desk.receiveClientText({
      from: janePhone,
      body: "also the footer",
      providerMessageId: "SMin2",
      mediaCount: 0,
    });
    expect(alertsToKyle(world.sms)).toHaveLength(1);
  });
});

describe("ticket desk: alerts follow the incoming message", () => {
  it("alerts Kyle when a Business-number text joins a Logged ticket", async () => {
    const world = setup();
    const { ticket, followUp } = await world.desk.createLoggedTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      loggedBy: kyle,
      title: "Swap the hero image",
      sharedText: "can you swap the hero image?",
    });
    await followUp();

    const joined = await world.desk.receiveClientText({
      from: janePhone,
      body: "also the footer",
      providerMessageId: "SMin1",
      mediaCount: 0,
    });

    expect(joined).toMatchObject({ status: "joined", ticket: { id: ticket.id } });
    expect(alertsToKyle(world.sms)).toEqual([`[#${ticket.number} Acme] also the footer`]);
    expect(world.store.relayAlerts).toHaveLength(1);
  });

  it("logs no alert when Kyle's phone has opted out, so no reply can follow one", async () => {
    const world = setup();
    await world.store.recordTextKeywordConsent({
      phoneE164: testKylePhone,
      consent: false,
      keyword: "STOP",
      occurredAt: world.clock.now().toISOString(),
    });

    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");
    await world.desk.receiveClientText({
      from: "+14785550199",
      body: "who is this?",
      providerMessageId: "SMin2",
      mediaCount: 0,
    });

    expect(alertsToKyle(world.sms)).toEqual([]);
    expect(world.store.relayAlerts).toEqual([]);
    expect(ticket.number).toBeGreaterThan(0);
  });
});

describe("ticket desk: Kyle's reply when the text can't be sent", () => {
  it.each([
    ["disabled", (world: ReturnType<typeof setup>) => (world.sms.disabled = true)],
    ["failing", (world: ReturnType<typeof setup>) => (world.sms.failing = true)],
  ])("emails the client instead when the gateway is %s", async (_name, breakGateway) => {
    const world = setup();
    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");
    breakGateway(world);

    const result = await world.desk.receiveRelayReply(kyleText("On it"));

    expect(result).toMatchObject({ status: "relayed", ticket: { id: ticket.id } });
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: [client.email], body: "On it" }),
    ]);
  });
});
