import { describe, expect, it, vi } from "vitest";
import { relayRejectionNotices } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail, testKylePhone, testSiteUrl, triageResult, created } from "@/lib/ticketDesk/testing";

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

    const { ticket, followUp } = created(await desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      author: client,
      title: "Swap the hero image",
      description: "can you swap the hero image?",
    }));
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

  it("alerts on each client message on a Text Ticket, whatever its Channel", async () => {
    const { desk, store, sms } = setup();
    const ticket = store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    const n = ticket.number;

    const joined = await desk.receiveClientText({
      from: janePhone,
      body: "the one on the home page",
      providerMessageId: "SMin2",
      mediaCount: 0,
    });
    if (joined.status !== "joined") throw new Error("expected the text to join");
    await desk.recordClientReply({
      ticketId: ticket.id,
      author: client,
      body: "Replying from email too",
      channel: "email",
    });
    await desk.recordClientReply({
      ticketId: ticket.id,
      author: client,
      body: "And from the portal",
      channel: "portal",
    });

    expect(alertsToKyle(sms)).toEqual([
      `[#${n} Acme · Jane Doe] the one on the home page\n${testSiteUrl}/admin/tickets/${ticket.id}`,
      `[#${n} Acme] Replying from email too`,
      `[#${n} Acme] And from the portal`,
    ]);
    expect(store.relayAlerts.map((alert) => alert.messageId)).toEqual([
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
    const { followUp } = created(await unconfigured.desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: null },
      author: client,
      title: "Hi",
      description: "Hello",
    }));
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


/**
 * A Text Ticket for Jane's texts. The first call seeds one (as a converted
 * Pending text would be) with a delivered Relay alert about it, as Kyle had
 * when it opened; later calls are Jane's texts, which join it.
 */
async function textTicket(world: ReturnType<typeof setup>, body: string, sid: string) {
  const active = [...world.store.tickets.values()].find(
    (ticket) => ticket.organizationId === "org-1" && ticket.status !== "done",
  );
  if (active) {
    const result = await world.desk.receiveClientText({ from: janePhone, body, providerMessageId: sid, mediaCount: 0 });
    if (result.status !== "joined") throw new Error(result.status);
    return result.ticket;
  }
  const now = world.clock.now().toISOString();
  const ticket = world.store.seedTextTicket({
    organizationId: "org-1",
    fromNumber: janePhone,
    title: body,
    description: body,
    createdAt: now,
    lastActivityAt: now,
    aiTriagedAt: now,
  });
  const alertId = await world.store.startRelayAlert({
    ticketId: ticket.id,
    messageId: null,
    body: `[#${ticket.number} Acme] ${body}`,
    sentAt: now,
  });
  await world.store.finishRelayAlert(alertId, `SMalert${sid}`);
  return ticket;
}

async function portalTicket(world: ReturnType<typeof setup>, title: string) {
  const { ticket, followUp } = created(await world.desk.createPortalTicket({
    organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
    author: client,
    title,
    description: title,
  }));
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

  it("`#new` moves the client's latest text onto a new Ticket, and replies on it", async () => {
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
    // The client's text moves with it: it's no longer on the original Ticket.
    expect(thread(world, original.id)).toEqual([]);
    expect(thread(world, result.ticket.id)).toEqual([
      expect.objectContaining({ authorId: null, body: "Separate thing: our domain renews next week" }),
      expect.objectContaining({ authorId: kyle.id, body: "I'll handle the renewal", visibility: "public" }),
    ]);
    // Kyle's reply goes out on the new Ticket, to the client who texted.
    expect(world.sms.sent.filter((m) => m.to === janePhone).at(-1)?.body).toBe(
      "I'll handle the renewal",
    );
    // Later replies to the client about the new Ticket go to the same number.
    expect(await world.store.findTextNumberForTicket(result.ticket.id)).toBe(janePhone);
    // Both Tickets note the split internally.
    expect(world.store.messagesFor(original.id).at(-1)).toMatchObject({
      visibility: "internal",
      isSystem: true,
      body: `Split into #${result.ticket.number}.`,
    });
    expect(world.store.relayReplies.at(-1)).toMatchObject({
      outcome: "split",
      ticketId: result.ticket.id,
      messageId: expect.any(String),
    });

    // Triage runs before Kyle hears the new number, so the alert carries its flags.
    world.triage.next = { triage: triageResult({ suggested_priority: "urgent" }), hasScope: false };
    await result.followUp();
    expect(world.store.tickets.get(result.ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(alertsToKyle(world.sms).at(-1)).toBe(
      `[#${result.ticket.number} Acme] Split from #${original.number}: Separate thing: our domain renews next week\n⚠ urgent`,
    );
    expect(world.notion.taskFor(result.ticket.id)).not.toBeNull();
    // A plain reply now goes to the new Ticket.
    const next = await world.desk.receiveRelayReply(kyleText("Renewed."));
    expect(next).toMatchObject({ status: "relayed", ticket: { id: result.ticket.id } });
  });

  it("`#new` splits a Business-number text that joined a Portal Ticket", async () => {
    const world = setup();
    const portal = await portalTicket(world, "Swap the hero image");
    world.clock.set("2026-12-02T16:00:00.000Z");
    const joined = await world.desk.receiveClientText({
      from: janePhone,
      body: "Also, the domain renews next week",
      providerMessageId: "SMjoin",
      mediaCount: 0,
    });
    expect(joined).toMatchObject({ status: "joined", ticket: { id: portal.id } });

    const result = await world.desk.receiveRelayReply(kyleText("#new"));

    if (result.status !== "split") throw new Error(`expected a split, got ${result.status}`);
    expect(result.ticket).toMatchObject({ channel: "text", description: "Also, the domain renews next week" });
    expect(thread(world, portal.id)).toEqual([]);
    expect(thread(world, result.ticket.id).map((m) => m.body)).toEqual([
      "Also, the domain renews next week",
    ]);
    expect(await world.store.findTextNumberForTicket(result.ticket.id)).toBe(janePhone);
  });

  it("`#new` never splits the text that opened a Text Ticket", async () => {
    const world = setup();
    await textTicket(world, "can you swap the hero image?", "SMin1");

    expect(await world.desk.receiveRelayReply(kyleText("#new"))).toEqual({
      status: "rejected",
      reason: "nothing_to_split",
    });
    expect(world.store.tickets.size).toBe(1);
  });

  it("`#new` never moves a split-off text again", async () => {
    const world = setup();
    await portalTicket(world, "Swap the hero image");
    world.clock.set("2026-12-02T16:00:00.000Z");
    await textTicket(world, "Also, the domain renews next week", "SMjoin");
    const split = await world.desk.receiveRelayReply(kyleText("#new"));
    if (split.status !== "split") throw new Error(`expected a split, got ${split.status}`);
    await split.followUp();

    // The latest alert is now about the new Ticket: its text opened it.
    expect(await world.desk.receiveRelayReply(kyleText("#new"))).toEqual({
      status: "rejected",
      reason: "nothing_to_split",
    });
    expect(world.store.tickets.size).toBe(2);
    expect(thread(world, split.ticket.id).map((m) => m.body)).toEqual([
      "Also, the domain renews next week",
    ]);
    expect(alertsToKyle(world.sms).at(-1)).toBe(relayRejectionNotices.nothing_to_split);

    // A text that joins later can still be split off.
    world.clock.set("2026-12-02T17:00:00.000Z");
    await textTicket(world, "And the logo is blurry", "SMjoin2");
    expect(await world.desk.receiveRelayReply(kyleText("#new"))).toMatchObject({ status: "split" });
  });

  it("`#new` splits once, with Kyle's reply, when delivery fails and the webhook is retried", async () => {
    const world = setup();
    await textTicket(world, "can you swap the hero image?", "SMin1");
    world.clock.set("2026-12-02T16:00:00.000Z");
    await textTicket(world, "Also: the domain", "SMin2");
    await textTicket(world, "And the footer", "SMin3");
    const reply = kyleText("#new On it");

    // The split and Kyle's reply commit together, then delivery fails.
    world.sms.failing = true;
    const emails = world.store.listClientEmails;
    world.store.listClientEmails = async () => {
      throw new Error("database went away");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await world.desk.receiveRelayReply(reply);
    world.store.listClientEmails = emails;
    world.sms.failing = false;
    const retry = await world.desk.receiveRelayReply(reply);
    error.mockRestore();

    if (first.status !== "split") throw new Error(`expected a split, got ${first.status}`);
    expect(first.messageId).toEqual(expect.any(String));
    expect(thread(world, first.ticket.id).map((m) => m.body)).toEqual(["And the footer", "On it"]);
    expect(retry).toEqual({ status: "duplicate" });
    // One new Ticket, holding only the latest text; the earlier one stays put.
    expect(world.store.tickets.size).toBe(2);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "split", ticketId: first.ticket.id, messageId: first.messageId }),
    ]);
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
    expect(world.sms.sent.filter((m) => m.to === janePhone)).toEqual([]);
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

    world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    await world.desk.receiveClientText({ from: janePhone, body: "hello?", providerMessageId: "SMin1", mediaCount: 0 });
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
    expect(alertsToKyle(world.sms)).toEqual([
      `[#${ticket.number} Acme · Jane Doe] also the footer\n${testSiteUrl}/admin/tickets/${ticket.id}`,
    ]);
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

    const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    await world.desk.receiveClientText({ from: janePhone, body: "hello?", providerMessageId: "SMin0", mediaCount: 0 });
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

describe("ticket desk: only delivered alerts can be answered", () => {
  it("logs an alert the gateway didn't send, but a reply to it is rejected", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    world.sms.disabled = true;
    await world.desk.receiveClientText({ from: janePhone, body: "the one on the home page", providerMessageId: "SMin1", mediaCount: 0 });
    world.sms.disabled = false;

    expect(world.store.relayAlerts).toEqual([
      expect.objectContaining({ ticketId: ticket.id, providerMessageId: null }),
    ]);
    const plain = await world.desk.receiveRelayReply(kyleText("On it"));
    const numbered = await world.desk.receiveRelayReply(kyleText(`#${ticket.number} On it`));

    expect(plain).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(numbered).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(thread(world, ticket.id).map((m) => m.body)).toEqual(["the one on the home page"]);
  });

  it("routes a plain reply past a newer unsent alert to the last delivered one", async () => {
    const world = setup();
    const delivered = await portalTicket(world, "Delivered alert");
    world.sms.disabled = true;
    const unsent = await portalTicket(world, "Unsent alert");
    world.sms.disabled = false;

    const result = await world.desk.receiveRelayReply(kyleText("On it"));

    expect(result).toMatchObject({ status: "relayed", ticket: { id: delivered.id } });
    expect(thread(world, unsent.id)).toEqual([]);
  });

  it("rejects a reply once the only delivered alert is over 7 days old, even with a newer unsent one", async () => {
    const world = setup();
    const old = await portalTicket(world, "Old alert");
    world.clock.set("2026-12-09T15:00:00.000Z");
    world.sms.disabled = true;
    await portalTicket(world, "Unsent alert");
    world.sms.disabled = false;
    world.clock.set("2026-12-09T15:00:01.000Z");

    expect(await world.desk.receiveRelayReply(kyleText("On it"))).toEqual({
      status: "rejected",
      reason: "no_recent_alert",
    });
    expect(await world.desk.receiveRelayReply(kyleText(`#${old.number} On it`))).toEqual({
      status: "rejected",
      reason: "no_recent_alert",
    });
  });
});

describe("ticket desk: retried webhooks after a failure", () => {
  it("posts a joined text once when the webhook is replayed after a failure", async () => {
    const world = setup();
    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");
    const text = { from: janePhone, body: "the one on the home page", providerMessageId: "SMin2", mediaCount: 0 };

    // The text is saved, then logging Kyle's alert fails (so it isn't sent).
    const record = world.store.startRelayAlert;
    world.store.startRelayAlert = async () => {
      throw new Error("database went away");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await world.desk.receiveClientText(text);
    world.store.startRelayAlert = record;
    const retry = await world.desk.receiveClientText(text);
    error.mockRestore();

    expect(first).toMatchObject({ status: "joined", ticket: { id: ticket.id } });
    expect(retry).toEqual({ status: "duplicate" });
    expect(thread(world, ticket.id).map((m) => m.body)).toEqual(["the one on the home page"]);
  });

  it("writes nothing when saving a joined text fails, so the replay posts it once", async () => {
    const world = setup();
    const ticket = await textTicket(world, "can you swap the hero image?", "SMin1");
    const text = { from: janePhone, body: "the one on the home page", providerMessageId: "SMin2", mediaCount: 0 };

    const intake = world.store.receiveClientTextIntake;
    world.store.receiveClientTextIntake = async () => {
      throw new Error("database went away");
    };
    await expect(world.desk.receiveClientText(text)).rejects.toThrow();
    world.store.receiveClientTextIntake = intake;
    const retry = await world.desk.receiveClientText(text);

    expect(retry).toMatchObject({ status: "joined" });
    expect(thread(world, ticket.id).map((m) => m.body)).toEqual(["the one on the home page"]);
  });

  it("posts Kyle's Relay reply once when delivery fails and the webhook is replayed", async () => {
    const world = setup();
    const ticket = await portalTicket(world, "Swap the hero image");
    const reply = kyleText("On it");

    // The reply is saved, then emailing the client fails.
    const emails = world.store.listClientEmails;
    world.store.listClientEmails = async () => {
      throw new Error("database went away");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await world.desk.receiveRelayReply(reply);
    world.store.listClientEmails = emails;
    const retry = await world.desk.receiveRelayReply(reply);
    error.mockRestore();

    expect(first).toMatchObject({ status: "relayed", ticket: { id: ticket.id } });
    expect(retry).toEqual({ status: "duplicate" });
    expect(thread(world, ticket.id).map((m) => m.body)).toEqual(["On it"]);
  });

  it("leaves nothing when posting a plain reply is interrupted, so the replay relays it once", async () => {
    const world = setup();
    const ticket = await portalTicket(world, "Swap the hero image");
    const reply = kyleText("On it");

    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);

    const retry = await world.desk.receiveRelayReply(reply);
    const again = await world.desk.receiveRelayReply(reply);

    expect(retry).toMatchObject({ status: "relayed", ticket: { id: ticket.id } });
    expect(again).toEqual({ status: "duplicate" });
    expect(thread(world, ticket.id).map((m) => m.body)).toEqual(["On it"]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "relayed", ticketId: ticket.id, messageId: expect.any(String) }),
    ]);
  });

  it("leaves nothing when a `#new` split is interrupted, so the replay splits it once", async () => {
    const world = setup();
    const original = await textTicket(world, "can you swap the hero image?", "SMin1");
    world.clock.set("2026-12-02T16:00:00.000Z");
    await textTicket(world, "Separate thing: our domain", "SMin2");
    const reply = kyleText("#new On it");

    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);
    expect(world.store.tickets.size).toBe(1);

    const retry = await world.desk.receiveRelayReply(reply);
    const again = await world.desk.receiveRelayReply(reply);

    if (retry.status !== "split") throw new Error(`expected a split, got ${retry.status}`);
    expect(again).toEqual({ status: "duplicate" });
    expect(world.store.tickets.size).toBe(2);
    expect(thread(world, retry.ticket.id).map((m) => m.body)).toEqual([
      "Separate thing: our domain",
      "On it",
    ]);
    expect(thread(world, original.id).map((m) => m.body)).toEqual([]);
  });

  it("leaves nothing when logging a rejection is interrupted, so the replay rejects and tells Kyle once", async () => {
    const world = setup();
    const reply = kyleText("Done!"); // no alert in the last 7 days

    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);
    expect(alertsToKyle(world.sms)).toEqual([]);

    const retry = await world.desk.receiveRelayReply(reply);
    const again = await world.desk.receiveRelayReply(reply);

    expect(retry).toEqual({ status: "rejected", reason: "no_recent_alert" });
    expect(again).toEqual({ status: "duplicate" });
    expect(alertsToKyle(world.sms)).toEqual([relayRejectionNotices.no_recent_alert]);
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "no_recent_alert" }),
    ]);
  });

  it("never logs a Relay reply without its outcome", async () => {
    const world = setup();
    await portalTicket(world, "Swap the hero image");
    await world.desk.receiveRelayReply(kyleText("On it"));
    await world.desk.receiveRelayReply(kyleText("#999 hi"));

    for (const row of world.store.relayReplies) {
      expect(row.outcome).toEqual(expect.any(String));
    }
  });

  it("writes nothing for a Relay reply that failed before posting, so the replay delivers it", async () => {
    const world = setup();
    const ticket = await portalTicket(world, "Swap the hero image");
    const reply = kyleText("On it");

    const findAuthor = world.store.findAdminAuthor;
    world.store.findAdminAuthor = async () => {
      throw new Error("database went away");
    };
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    world.store.findAdminAuthor = findAuthor;
    const retry = await world.desk.receiveRelayReply(reply);

    expect(retry).toMatchObject({ status: "relayed" });
    expect(thread(world, ticket.id).map((m) => m.body)).toEqual(["On it"]);
  });
});
