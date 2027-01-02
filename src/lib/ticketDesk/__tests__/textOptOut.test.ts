import { describe, expect, it } from "vitest";
import {
  doneText,
  TEXT_HELP_REPLY,
  TEXT_START_REPLY,
  TEXT_STOP_REPLY,
  WELCOME_TEXT,
} from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: ["jane@acme.com"],
  });
  world.store.addContactPhone({
    organizationId: "org-1",
    contactName: "Jane Doe",
    phoneE164: janePhone,
  });
  return world;
}

let sid = 0;
function text(body: string, from = janePhone) {
  sid += 1;
  return { from, body, providerMessageId: `SMopt${sid}`, mediaCount: 0 };
}

// sms_consents_keyword_matches_consent (20261202160000_sms_consents.sql):
// the only keyword rows the database accepts.
const STOP_FAMILY = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"];
const START_FAMILY = ["START", "YES", "UNSTOP"];

describe("ticket desk: keyword rows the consent record accepts", () => {
  it.each([...STOP_FAMILY, ...START_FAMILY, "help", "INFO", " Stop ", "yes", "stop please"])(
    "%j records nothing the database would reject",
    async (word) => {
      const { desk, store } = setup();
      await desk.receiveClientText(text(word));
      for (const row of store.smsConsents) {
        const family = row.consent ? START_FAMILY : STOP_FAMILY;
        expect(family).toContain(row.keyword);
      }
      const upper = word.trim().toUpperCase();
      // YES from a number that isn't opted out is an ordinary text
      // (yesReplyAndOptOutType.test.ts).
      const expected =
        STOP_FAMILY.includes(upper) || (START_FAMILY.includes(upper) && upper !== "YES") ? 1 : 0;
      expect(store.smsConsents).toHaveLength(expected);
    },
  );
});

describe("ticket desk: STOP, START and HELP", () => {
  it("records STOP as a consent-withdrawn keyword row and creates no Ticket", async () => {
    const { desk, store, sms } = setup();

    const result = await desk.receiveClientText(text("Stop"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "stop" });
    expect(store.smsConsents).toEqual([
      expect.objectContaining({ phoneE164: janePhone, consent: false, keyword: "STOP" }),
    ]);
    expect(await store.isTextOptedOut(janePhone)).toBe(true);
    expect(store.tickets.size).toBe(0);
    expect(sms.sent).toEqual([]);
  });

  it("still keeps an opted-out number's later text in the Inbox", async () => {
    const { desk, store } = setup();
    await desk.receiveClientText(text("STOP"));

    const result = await desk.receiveClientText(text("The contact form is broken again"));

    expect(result.status).toBe("pending");
    expect(store.conversationFor("org-1").map((entry) => entry.body)).toEqual([
      "The contact form is broken again",
    ]);
  });

  it("emails Kyle's reply instead of texting an opted-out client", async () => {
    const { desk, store, sms, mailer } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    await desk.receiveClientText(text("unsubscribe"));
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "Fixed.",
      channel: "portal",
      visibility: "public",
    });

    expect(sms.sent).toEqual([]);
    expect(mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], body: "Fixed." }),
    ]);
  });

  it("suppresses every desk text to an opted-out number, Done notices included", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("STOP"));

    // Any text the desk sends goes through the opt-out check.
    const sent = await desk.sendText({ to: janePhone, body: "Ticket #1 is Done." });

    expect(sent).toEqual({ status: "opted_out" });
    expect(sms.sent).toEqual([]);
    expect(await store.isTextOptedOut(janePhone)).toBe(true);
  });

  it("resumes texts after START", async () => {
    const { desk, store, sms, clock } = setup();
    await desk.receiveClientText(text("STOP"));
    clock.set("2026-12-02T15:05:00.000Z");

    const result = await desk.receiveClientText(text("start"));
    await desk.receiveClientText(text("The contact form is broken again"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "start" });
    // Append-only: START adds a row; the STOP row stays as history.
    expect(store.smsConsents.map((row) => [row.keyword, row.consent])).toEqual([
      ["STOP", false],
      ["START", true],
    ]);
    expect(await store.isTextOptedOut(janePhone)).toBe(false);
    expect(store.conversationFor("org-1")).toHaveLength(1);
    // A client's text gets no automated reply; only Kyle's alert goes out.
    expect(sms.sent.filter((message) => message.to === janePhone)).toEqual([]);
  });

  it("sends no keyword replies itself: Twilio answers STOP, START and HELP", async () => {
    const { desk, store, sms } = setup();

    const result = await desk.receiveClientText(text("HELP"));
    await desk.receiveClientText(text("info"));
    await desk.receiveClientText(text("STOP"));
    await desk.receiveClientText(text("START"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "help" });
    expect(store.tickets.size).toBe(0);
    expect(sms.sent).toEqual([]);
    // HELP is not a consent event.
    expect(store.smsConsents.map((row) => row.keyword)).toEqual(["STOP", "START"]);
  });

  it("lets STOP win a START received at the same moment", async () => {
    const { desk, store } = setup();

    await desk.receiveClientText(text("START"));
    await desk.receiveClientText(text("STOP"));
    await desk.receiveClientText(text("START"));

    expect(await store.isTextOptedOut(janePhone)).toBe(true);
  });

  it("records a retried keyword webhook once", async () => {
    const { desk, store } = setup();
    const stop = text("STOP");

    await desk.receiveClientText(stop);
    expect(await desk.receiveClientText(stop)).toEqual({ status: "duplicate" });

    expect(store.smsConsents).toHaveLength(1);
  });

  it("records opt-outs from numbers not saved to any client", async () => {
    const { desk, store, sms } = setup();
    const stranger = "+14785550999";

    await desk.receiveClientText(text("STOP", stranger));
    await desk.receiveClientText(text("HELP", stranger));

    expect(await store.isTextOptedOut(stranger)).toBe(true);
    expect(store.tickets.size).toBe(0);
    expect(sms.sent).toEqual([]);
  });

  it("doesn't join an Open Ticket with a keyword", async () => {
    const { desk, store } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };

    await desk.receiveClientText(text("STOP"));
    await desk.receiveClientText(text("START"));
    await desk.receiveClientText(text("HELP"));

    expect(store.messagesFor(opened.ticket.id)).toEqual([]);
  });
});

describe("ticket desk: Client setup welcome text", () => {
  // The welcome text needs recorded SMS consent (welcomeTextConsent.test.ts).
  function setupConsented() {
    const world = setup();
    world.store.seedWebFormConsent(janePhone);
    return world;
  }

  it("welcomes a newly saved number once", async () => {
    const { desk, sms } = setupConsented();

    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "sent" });
    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "already_sent" });

    expect(sms.sent).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);

  });

  it("lets Kyle resend the welcome text", async () => {
    const { desk, sms } = setupConsented();
    await desk.welcomeContactNumber(janePhone);

    expect(await desk.resendWelcomeText(janePhone)).toEqual({ status: "sent" });

    expect(sms.sent).toEqual([
      { to: janePhone, body: WELCOME_TEXT },
      { to: janePhone, body: WELCOME_TEXT },
    ]);
  });

  it("never welcomes an opted-out number, even on resend", async () => {
    const { desk, sms } = setupConsented();
    await desk.receiveClientText(text("STOP"));

    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "opted_out" });
    expect(await desk.resendWelcomeText(janePhone)).toEqual({ status: "opted_out" });
    expect(sms.sent).toEqual([]);
  });

  it("doesn't count a welcome as sent while texting is off or failing", async () => {
    const { desk, sms } = setupConsented();

    sms.disabled = true;
    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "not_sent" });
    sms.disabled = false;
    sms.failing = true;
    // A gateway error is flagged, so a follow-up retries it.
    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "not_sent", failed: true });
    sms.failing = false;

    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "sent" });
    expect(sms.sent).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);
  });
});

describe("ticket desk: a number saved with texting turned off", () => {
  function setupTextingOff() {
    const world = setup();
    world.store.addContactPhone({
      organizationId: "org-1",
      contactName: "Bob Doe",
      phoneE164: "+14785550102",
      textingEnabled: false,
    });
    world.store.seedWebFormConsent("+14785550102");
    return world;
  }

  it("gets no welcome text, and it isn't counted as sent", async () => {
    const { desk, store, sms } = setupTextingOff();

    expect(await desk.welcomeContactNumber("+14785550102")).toEqual({ status: "texting_off" });
    expect(await desk.resendWelcomeText("+14785550102")).toEqual({ status: "texting_off" });

    expect(sms.sent).toEqual([]);
    expect(store.welcomeTexts.has("+14785550102")).toBe(false);
  });

  it("gets Kyle's replies by email instead of text", async () => {
    const { desk, store, sms, mailer } = setupTextingOff();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: "+14785550102" }) };

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "Fixed.",
      channel: "portal",
      visibility: "public",
    });

    expect(sms.sent.filter((m) => m.to === "+14785550102")).toEqual([]);
    expect(mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], body: "Fixed." }),
    ]);
  });
});

describe("ticket desk: the Done notice on a Text Ticket", () => {
  it("is a text to the number that texted, not an email", async () => {
    const { desk, store, sms, mailer } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    sms.sent.length = 0;

    await desk.setTicketState({ ticketId: opened.ticket.id, status: "done", actorId: kyle.id });

    expect(sms.sent).toEqual([{ to: janePhone, body: doneText(opened.ticket.number) }]);
    expect(mailer.sentOf("done")).toEqual([]);
  });

  it("is emailed instead when the client opted out", async () => {
    const { desk, store, sms, mailer } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    await desk.receiveClientText(text("STOP"));
    sms.sent.length = 0;

    await desk.setTicketState({ ticketId: opened.ticket.id, status: "done", actorId: kyle.id });

    expect(sms.sent).toEqual([]);
    expect(mailer.sentOf("done")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"] }),
    ]);
  });
});

describe("client texts: carrier sample messages", () => {
  // Kyle pastes these into the Twilio campaign and Advanced Opt-Out; change
  // them only together with those settings.
  it("keeps the exact copy", () => {
    expect(WELCOME_TEXT).toBe(
      "KYGR Solutions: This is Kyle's business line. Text here anytime and I'll track it. Msg & data rates may apply. Reply HELP for help, STOP to opt out.",
    );
    expect(doneText(12)).toBe(
      "KYGR Solutions: I've finished ticket #12. Reply here if anything still needs work.",
    );
    expect(TEXT_HELP_REPLY).toBe(
      "KYGR Solutions LLC: Kyle's business line. For help, text (478) 777-5799 or email kylegreer@kygrsolutions.com. Msg & data rates may apply. Reply STOP to opt out.",
    );
    expect(TEXT_STOP_REPLY).toBe(
      "KYGR Solutions: You're unsubscribed and will get no more texts from this number. Reply START to resubscribe.",
    );
    expect(TEXT_START_REPLY).toBe(
      "KYGR Solutions: You're resubscribed. Text here anytime. Msg & data rates may apply. Reply HELP for help, STOP to opt out.",
    );
  });

  it("names the brand in every message", () => {
    for (const message of [
      WELCOME_TEXT,
          doneText(1),
      TEXT_HELP_REPLY,
      TEXT_STOP_REPLY,
      TEXT_START_REPLY,
    ]) {
      expect(message.startsWith("KYGR Solutions")).toBe(true);
    }
  });
});
