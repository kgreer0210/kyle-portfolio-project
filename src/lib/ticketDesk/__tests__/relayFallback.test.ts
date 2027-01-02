import { afterEach, describe, expect, it, vi } from "vitest";
import { notionTaskUncertainNotice, RELAY_DELIVERY_MAX_ATTEMPTS } from "@/lib/ticketDesk/desk";
import type { DeskConfig } from "@/lib/ticketDesk/ports";
import {
  created,
  createTestDesk,
  testAdminEmail,
  testKylePhone,
  testSiteUrl,
  triageResult,
} from "@/lib/ticketDesk/testing";

const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };
const jane = { id: "user-1", email: "jane@acme.example" };
const janePhone = "+14785550101";
const strangerPhone = "+14785550999";
const bankDocument = { bankDocumentId: "doc-1", organizationId: "org-1", organizationName: "Acme" };

function setup(config: Partial<DeskConfig> = {}) {
  const world = createTestDesk(config);
  world.store.addOrganization({ ...acme, memberEmails: [jane.email, "sam@acme.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.relayFallback.channels = ["email", "discord"];
  for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  return world;
}
type World = ReturnType<typeof setup>;

const toKyle = (world: World) => world.sms.sent.filter((text) => text.to === testKylePhone);
const everything = (world: World) => JSON.stringify(world.relayFallback.sent);

async function optOut(world: World) {
  await world.store.recordTextKeywordConsent({
    phoneE164: testKylePhone,
    consent: false,
    keyword: "STOP",
    occurredAt: world.clock.now().toISOString(),
  });
}

async function openPortal(world: World) {
  const opened = created(
    await world.desk.createPortalTicket({ organization: acme, author: jane, title: "Form", description: "It broke." }),
  );
  await opened.followUp();
  return opened.ticket;
}

async function resume(world: World) {
  world.clock.set("2026-12-03T14:00:00.000Z");
  world.store.expireFollowUpClaims();
  return world.desk.resumeUnfinishedFollowUps();
}

function text(world: World, from = janePhone, body = "Can you call me?") {
  return world.desk.receiveClientText({ from, body, providerMessageId: `SMin-${from}`, mediaCount: 0 });
}

function reply(world: World, ticketId: string, body = "Any news?") {
  return world.desk.recordClientReply({ ticketId, author: jane, body, channel: "portal" });
}

function allFailing(world: World) {
  world.sms.failing = true;
  world.relayFallback.failing = ["email", "discord"];
}

function allWorking(world: World) {
  world.sms.failing = false;
  world.relayFallback.failing = [];
}

/** Each alert the daily sweep retries itself; returns the link it must carry. */
const retriedAlerts: Array<[string, (world: World) => Promise<string>]> = [
  [
    "a client reply",
    async (world) => {
      const ticket = world.store.seedTicket({ organizationId: "org-1" });
      await reply(world, ticket.id);
      return `${testSiteUrl}/admin/tickets/${ticket.id}`;
    },
  ],
  [
    "a client text that joins a Ticket",
    async (world) => {
      const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
      await text(world);
      return `${testSiteUrl}/admin/tickets/${ticket.id}`;
    },
  ],
  [
    "a Pending text",
    async (world) => {
      await text(world);
      return `${testSiteUrl}/admin/inbox/org-1`;
    },
  ],
  [
    "an Unmatched text",
    async (world) => {
      await text(world, strangerPhone);
      return `${testSiteUrl}/admin/tickets/unmatched`;
    },
  ],
  [
    "a Bank document",
    async (world) => {
      await world.desk.alertBankDocumentReceived(bankDocument);
      return `${testSiteUrl}/admin/clients/org-1?tab=bank-documents`;
    },
  ],
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: a Relay alert that can't be texted", () => {
  it("uses no fallback when the text goes out", async () => {
    const world = setup();
    await openPortal(world);
    await text(world);
    expect(toKyle(world)).toHaveLength(2);
    expect(world.relayFallback.sent).toEqual([]);
  });

  it.each<[string, (world: World) => unknown, Partial<DeskConfig>?]>([
    ["the gateway is disabled", (world) => (world.sms.disabled = true)],
    ["Twilio refuses it", (world) => (world.sms.failing = true)],
    ["Kyle's phone opted out", optOut],
    ["the opt-out check fails", (world) => (world.store.failOptOutLookup = true)],
    ["Kyle's phone isn't configured", () => undefined, { kylePersonalPhone: null }],
  ])("is emailed once when %s, for a new Ticket and a Bank document", async (_name, arrange, config) => {
    const world = setup(config);
    await arrange(world);
    const ticket = await openPortal(world);

    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("sent");
    expect(await resume(world)).toEqual({ resumed: 0, errors: 0 });

    expect(toKyle(world)).toEqual([]);
    expect(world.relayFallback.sent.map(({ channel, url }) => [channel, url])).toEqual([
      ["email", `${testSiteUrl}/admin/tickets/${ticket.id}`],
      ["email", `${testSiteUrl}/admin/clients/org-1?tab=bank-documents`],
    ]);
    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
  });

  it("goes to Discord when email is refused", async () => {
    const world = setup();
    world.sms.disabled = true;
    world.relayFallback.failing = ["email"];
    await text(world);
    expect(world.relayFallback.sent.map((alert) => alert.channel)).toEqual(["discord"]);
  });

  it("is never sent on another channel when the text may have gone out", async () => {
    const world = setup();
    world.sms.timingOut = true;
    await text(world);
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("uncertain");
    world.sms.timingOut = false;
    await world.desk.retryFailedRelayAlerts();
    expect(toKyle(world)).toHaveLength(2);
    expect(world.relayFallback.sent).toEqual([]);
  });

  it("is never sent again when the email may have gone out", async () => {
    const world = setup();
    world.sms.disabled = true;
    world.relayFallback.timingOut = ["email"];
    await text(world);
    const ticket = await openPortal(world);
    world.relayFallback.timingOut = [];
    await world.desk.retryFailedRelayAlerts();
    await resume(world);
    expect(world.relayFallback.sent.map((alert) => alert.channel)).toEqual(["email", "email"]);
    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
  });

  it("stays silent for Logged tickets and internal notes", async () => {
    const world = setup();
    world.sms.disabled = true;
    const kyle = { id: "admin-1", email: testAdminEmail };
    const logged = await world.desk.createLoggedTicket({
      organization: acme,
      loggedBy: kyle,
      title: "Form",
      sharedText: "It broke.",
    });
    await logged.followUp();
    await reply(world, logged.ticket.id);
    const ticket = world.store.seedTicket({ organizationId: "org-1" });
    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "private",
      channel: "portal",
      visibility: "internal",
    });
    expect(world.relayFallback.sent).toEqual([]);
    expect(world.store.relayDeliveries).toEqual([]);
  });
});

describe("ticket desk: what a fallback alert carries", () => {
  it("emails the alert's own text and flags, never the triage summary", async () => {
    const world = setup();
    world.sms.disabled = true;
    world.triage.next = {
      triage: triageResult({ suggested_priority: "urgent", summary: "Internal summary." }),
      hasScope: false,
    };
    const ticket = await openPortal(world);
    expect(world.relayFallback.sent[0].text).toBe(`[#${ticket.number} Acme] Form: It broke.\n⚠ urgent`);
    expect(everything(world)).not.toContain("Internal summary.");
  });

  it("keeps phone numbers out of email", async () => {
    const world = setup();
    world.sms.disabled = true;
    await text(world, strangerPhone, "stranger words");
    await text(world, janePhone, "Call my cell (478) 555-0123 or +14785550124");
    expect(world.relayFallback.sent).toHaveLength(2);
    expect(everything(world)).not.toMatch(/555|stranger words/);
  });

  it("doesn't say why the text wasn't sent", async () => {
    const world = setup();
    await optOut(world);
    await text(world);
    expect(world.relayFallback.sent).toHaveLength(1);
    expect(everything(world)).not.toMatch(/opt|STOP/i);
  });

  it("sends Discord only a generic notice and the link", async () => {
    const world = setup();
    world.sms.disabled = true;
    world.relayFallback.channels = ["discord"];
    world.triage.next = { triage: triageResult({ suggested_priority: "urgent" }), hasScope: false };
    await text(world);
    await text(world, strangerPhone);
    await world.desk.alertBankDocumentReceived(bankDocument);
    await openPortal(world);
    expect(world.relayFallback.sent).toHaveLength(4);
    expect(everything(world)).not.toMatch(/Acme|Jane|call me|555|broke|urgent/);
  });
});

describe("ticket desk: alerts a follow-up retries", () => {
  it("leaves a new Ticket's alert to its follow-up alone", async () => {
    const world = setup();
    allFailing(world);
    const ticket = await openPortal(world);
    expect(world.store.relayDeliveries).toEqual([]);
    expect(world.notion.tasks.size).toBe(1);

    world.sms.disabled = true;
    allWorking(world);
    await world.desk.retryFailedRelayAlerts();
    expect(world.relayFallback.sent).toEqual([]);
    await resume(world);
    await resume(world);
    expect(world.relayFallback.sent).toHaveLength(1);
    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
  });

  it("emails the notice about an unknown Notion create, and retries it until it goes out", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });
    world.store.seedTicketFollowUp(ticket.id);
    world.notion.timingOut = true;
    world.sms.disabled = true;
    world.relayFallback.failing = ["email", "discord"];

    await world.desk.resumeUnfinishedFollowUps();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(false);

    world.relayFallback.failing = [];
    await resume(world);
    await resume(world);
    expect(world.relayFallback.sent).toMatchObject([
      {
        channel: "email",
        text: notionTaskUncertainNotice(ticket.number),
        url: `${testSiteUrl}/admin/tickets/${ticket.id}`,
      },
    ]);
    expect(world.store.relayDeliveries).toEqual([]);
    expect(world.store.followUps.get(ticket.id)?.done).toBe(true);
  });

  it("still creates the Notion task with no channel configured", async () => {
    const world = setup({ kylePersonalPhone: null });
    world.relayFallback.channels = [];
    const ticket = await openPortal(world);
    expect(world.notion.taskFor(ticket.id)).not.toBeNull();
    expect(world.store.followUps.get(ticket.id)?.done).toBe(false);
  });
});

describe.each(retriedAlerts)("ticket desk: the alert about %s", (_name, alert) => {
  it("falls back to email", async () => {
    const world = setup();
    world.sms.disabled = true;
    const url = await alert(world);
    expect(world.relayFallback.sent).toMatchObject([{ channel: "email", url }]);
    expect(world.mailer.sent.flatMap((email) => email.to)).not.toContain(testAdminEmail);
  });

  it("is retried by the sweep after every channel failed, and delivered once", async () => {
    const world = setup();
    allFailing(world);
    const url = await alert(world);
    expect(world.store.relayDeliveries.map((delivery) => delivery.state)).toEqual(["owed"]);

    allWorking(world);
    world.clock.set("2026-12-03T14:00:00.000Z");
    await Promise.all([world.desk.retryFailedRelayAlerts(), world.desk.retryFailedRelayAlerts()]);
    await world.desk.retryFailedRelayAlerts();

    expect(toKyle(world)).toHaveLength(1);
    expect(toKyle(world)[0].body.endsWith(url)).toBe(true);
    expect(world.store.relayDeliveries).toMatchObject([{ state: "delivered", via: "text", attempts: 2 }]);
  });
});

describe("ticket desk: retrying failed Relay alerts", () => {
  it("gives up after a bounded number of attempts when no channel is configured", async () => {
    const world = setup({ kylePersonalPhone: null });
    world.relayFallback.channels = [];
    await text(world);
    for (let run = 0; run < RELAY_DELIVERY_MAX_ATTEMPTS + 3; run += 1) await world.desk.retryFailedRelayAlerts();
    expect(world.store.relayDeliveries).toMatchObject([
      { state: "abandoned", attempts: RELAY_DELIVERY_MAX_ATTEMPTS },
    ]);
  });

  it("leaves alerts older than 7 days, and stops at its deadline", async () => {
    const world = setup();
    allFailing(world);
    await text(world);
    allWorking(world);

    expect(await world.desk.retryFailedRelayAlerts({ deadline: world.clock.now().getTime() })).toEqual({
      retried: 0,
      delivered: 0,
      errors: 0,
    });
    world.clock.set("2026-12-10T15:00:00.000Z");
    await world.desk.retryFailedRelayAlerts();
    expect(toKyle(world)).toEqual([]);
  });

  it("never resends an alert whose request died mid-send", async () => {
    const world = setup();
    vi.spyOn(world.store, "finishRelayDelivery").mockRejectedValue(new Error("db down"));
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("sent");
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("uncertain");
    await world.desk.retryFailedRelayAlerts();
    expect(toKyle(world)).toHaveLength(1);
  });

  it("reports a Bank document alert's state on a repeat without sending again", async () => {
    const world = setup();
    world.sms.disabled = true;
    world.relayFallback.failing = ["email", "discord"];
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("failed");
    world.relayFallback.failing = [];
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("failed");
    expect(world.relayFallback.sent).toEqual([]);

    expect(await world.desk.retryFailedRelayAlerts()).toEqual({ retried: 1, delivered: 1, errors: 0 });
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("sent");
    expect(world.relayFallback.sent).toHaveLength(1);
  });

  it("still alerts about a client text when the delivery can't be recorded", async () => {
    const world = setup();
    vi.spyOn(world.store, "startRelayDelivery").mockRejectedValue(new Error("db down"));
    await text(world);
    expect(toKyle(world)).toHaveLength(1);
    expect(await world.desk.alertBankDocumentReceived(bankDocument)).toBe("failed");
    expect(toKyle(world)).toHaveLength(1);
  });

  it("counts a failed listing and never throws", async () => {
    const world = setup();
    vi.spyOn(world.store, "listOwedRelayDeliveries").mockRejectedValue(new Error("db down"));
    expect(await world.desk.retryFailedRelayAlerts()).toEqual({ retried: 0, delivered: 0, errors: 1 });
  });
});
