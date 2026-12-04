import { describe, expect, it, vi } from "vitest";
import { adminInboxUrl, kylePhoneAutoAnswer } from "@/lib/ticketDesk/rules";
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
      `[#${ticket.number} Acme] Swap the hero image: can you swap the hero image?\n⚠ likely out of scope · ⚠ urgent\n${testSiteUrl}/admin/tickets/${ticket.id}`,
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
      `[#${n} Acme] Replying from email too\n${testSiteUrl}/admin/tickets/${ticket.id}`,
      `[#${n} Acme] And from the portal\n${testSiteUrl}/admin/tickets/${ticket.id}`,
    ]);
    expect(store.relayAlerts.map((alert) => alert.messageId)).toEqual([
      joined.messageId,
      expect.any(String),
      expect.any(String),
    ]);
  });

  it("quotes about 80 characters of a long portal reply, then links to the Ticket", async () => {
    const { desk, store, sms } = setup();
    const ticket = store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    const long = "The checkout page shows the wrong total when a coupon is applied and the cart has more than three items in it";

    await desk.recordClientReply({ ticketId: ticket.id, author: client, body: long, channel: "portal" });

    const [alert] = alertsToKyle(sms);
    const [line, link] = alert.split("\n");
    expect(line.startsWith(`[#${ticket.number} Acme] The checkout page`)).toBe(true);
    expect(line.endsWith("…")).toBe(true);
    expect(line.length).toBeLessThanOrEqual(`[#${ticket.number} Acme] `.length + 80);
    expect(link).toBe(`${testSiteUrl}/admin/tickets/${ticket.id}`);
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
 * Pending text would be); later calls are Jane's texts, which join it.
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

let kyleSid = 0;
function kyleText(body: string) {
  kyleSid += 1;
  return { body, providerMessageId: `SMkyle${kyleSid}` };
}

const autoAnswer = kylePhoneAutoAnswer(adminInboxUrl(testSiteUrl));

/** Everything a client could see or Kyle could act on, to show a text from Kyle's phone changed none of it. */
function clientFacingState(world: ReturnType<typeof setup>) {
  return {
    tickets: [...world.store.tickets.values()].map((ticket) => ({ ...ticket })),
    messages: world.store.messages.map((message) => ({ ...message })),
    conversation: world.store.conversationMessages.map((message) => ({ ...message })),
    unmatched: world.store.unmatchedTexts.map((text) => ({ ...text })),
    textsToClients: world.sms.sent.filter((message) => message.to !== testKylePhone),
    emails: [...world.mailer.sent],
    consents: [...world.store.smsConsents],
  };
}

describe("ticket desk: texts from Kyle's phone", () => {
  it("get one auto-answer with the Inbox link, and nothing reaches a client", async () => {
    const world = setup();
    await textTicket(world, "can you swap the hero image?", "SMin1");
    await textTicket(world, "the one on the home page", "SMin2");
    await portalTicket(world, "Swap the footer");
    const before = clientFacingState(world);
    const kyleTextsBefore = alertsToKyle(world.sms).length;

    const result = await world.desk.receiveKylePhoneText(kyleText("Sure, done by Friday"));

    expect(result).toEqual({ status: "auto_answered" });
    expect(alertsToKyle(world.sms).slice(kyleTextsBefore)).toEqual([autoAnswer]);
    expect(autoAnswer).toBe(
      `KYGR Solutions: Replies go out from the admin now, so this text went to no one. Open your Inbox: ${testSiteUrl}/admin/inbox`,
    );
    expect(clientFacingState(world)).toEqual(before);
  });

  it.each(["#1 On it", "#new On it", "IGNORE", "ignore."])(
    "treat %j like any other text: auto-answered, never routed",
    async (body) => {
      const world = setup();
      await textTicket(world, "can you swap the hero image?", "SMin1");
      await world.desk.receiveClientText({
        from: "+14785550998",
        body: "who is this?",
        providerMessageId: "SMstranger",
        mediaCount: 0,
      });
      const before = clientFacingState(world);

      const result = await world.desk.receiveKylePhoneText(kyleText(body));

      expect(result).toEqual({ status: "auto_answered" });
      expect(alertsToKyle(world.sms).at(-1)).toBe(autoAnswer);
      expect(clientFacingState(world)).toEqual(before);
      expect(world.store.unmatchedTexts[0].outcome).toBe("pending");
    },
  );

  it("are auto-answered even with no alert ever sent", async () => {
    const world = setup();

    expect(await world.desk.receiveKylePhoneText(kyleText("hello?"))).toEqual({ status: "auto_answered" });
    expect(world.sms.sent).toEqual([{ to: testKylePhone, body: autoAnswer }]);
  });

  it("are claimed by MessageSid, so a replayed webhook gets no second auto-answer", async () => {
    const world = setup();
    const text = kyleText("On it");

    const first = await world.desk.receiveKylePhoneText(text);
    const replay = await world.desk.receiveKylePhoneText(text);

    expect(first).toEqual({ status: "auto_answered" });
    expect(replay).toEqual({ status: "duplicate" });
    expect(alertsToKyle(world.sms)).toEqual([autoAnswer]);
    expect(world.store.inboundTexts).toEqual([
      expect.objectContaining({ providerMessageId: text.providerMessageId, fromNumber: testKylePhone }),
    ]);
  });

  it("leave nothing when the claim is interrupted, so the replay answers once", async () => {
    const world = setup();
    const text = kyleText("On it");

    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveKylePhoneText(text)).rejects.toThrow();
    expect(world.store.inboundTexts).toEqual([]);
    expect(world.sms.sent).toEqual([]);

    expect(await world.desk.receiveKylePhoneText(text)).toEqual({ status: "auto_answered" });
    expect(await world.desk.receiveKylePhoneText(text)).toEqual({ status: "duplicate" });
    expect(alertsToKyle(world.sms)).toEqual([autoAnswer]);
  });

  it("are never answered twice when the auto-answer fails to send, and say it wasn't sent", async () => {
    const world = setup();
    const text = kyleText("On it");
    world.sms.failing = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const first = await world.desk.receiveKylePhoneText(text);
    world.sms.failing = false;
    const replay = await world.desk.receiveKylePhoneText(text);
    error.mockRestore();

    expect(first).toEqual({ status: "auto_answer_not_sent" });
    expect(replay).toEqual({ status: "duplicate" });
    expect(world.sms.sent).toEqual([]);
  });

  it("report the auto-answer as not sent when the gateway isn't live or Kyle's phone opted out", async () => {
    const world = setup();
    world.sms.disabled = true;
    expect(await world.desk.receiveKylePhoneText(kyleText("On it"))).toEqual({ status: "auto_answer_not_sent" });

    world.sms.disabled = false;
    await world.desk.receiveKylePhoneText(kyleText("STOP"));
    expect(await world.desk.receiveKylePhoneText(kyleText("hello?"))).toEqual({ status: "auto_answer_not_sent" });
    expect(world.sms.sent).toEqual([]);
  });
});

describe("ticket desk: carrier keywords from Kyle's phone", () => {
  it("records Kyle's STOP as an opt-out, with no auto-answer and nothing sent to a client", async () => {
    const world = setup();
    await textTicket(world, "can you swap the hero image?", "SMin1");
    const textsToJane = () => world.sms.sent.filter((m) => m.to === janePhone);
    const before = textsToJane().length;

    const result = await world.desk.receiveKylePhoneText(kyleText("STOP"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "stop" });
    expect(textsToJane()).toHaveLength(before);
    expect(world.sms.sent.map((m) => m.body)).not.toContain(autoAnswer);
    expect(await world.store.isTextOptedOut(testKylePhone)).toBe(true);
  });

  it("records a keyword once on a replayed webhook, and HELP records no consent row", async () => {
    const world = setup();
    const stop = kyleText("stop");
    const help = kyleText("HELP");

    await world.desk.receiveKylePhoneText(stop);
    expect(await world.desk.receiveKylePhoneText(stop)).toEqual({ status: "duplicate" });
    expect(await world.desk.receiveKylePhoneText(help)).toEqual({ status: "carrier_keyword", keyword: "help" });

    expect(world.store.smsConsents).toEqual([
      expect.objectContaining({ phoneE164: testKylePhone, consent: false, keyword: "STOP" }),
    ]);
    expect(world.sms.sent).toEqual([]);
  });

  it("stops Kyle's alerts after his STOP, until his START", async () => {
    const world = setup();
    await world.desk.receiveKylePhoneText(kyleText("STOP"));

    world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    await world.desk.receiveClientText({ from: janePhone, body: "hello?", providerMessageId: "SMin1", mediaCount: 0 });
    expect(alertsToKyle(world.sms)).toEqual([]);

    world.clock.set("2026-12-02T15:05:00.000Z");
    await world.desk.receiveKylePhoneText(kyleText("START"));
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
});
