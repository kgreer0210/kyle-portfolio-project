import { describe, expect, it } from "vitest";
import {
  TEXT_ACKNOWLEDGEMENT,
  TEXT_HELP_REPLY,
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

describe("ticket desk: STOP, START and HELP", () => {
  it("records STOP as an opt-out and creates no Ticket", async () => {
    const { desk, store, sms } = setup();

    const result = await desk.receiveClientText(text("Stop"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "stop" });
    expect(store.textOptOuts.has(janePhone)).toBe(true);
    expect(store.tickets.size).toBe(0);
    expect(sms.sent).toEqual([]);
  });

  it("sends no acknowledgement to an opted-out number, but still keeps the Ticket", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("STOP"));

    const result = await desk.receiveClientText(text("The contact form is broken again"));

    expect(result.status).toBe("opened");
    expect(store.tickets.size).toBe(1);
    expect(sms.sent).toEqual([]);
  });

  it("emails Kyle's reply instead of texting an opted-out client", async () => {
    const { desk, sms, mailer } = setup();
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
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
    expect(store.textOptOuts.has(janePhone)).toBe(true);
  });

  it("resumes texts after START", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("STOP"));

    const result = await desk.receiveClientText(text("start"));
    await desk.receiveClientText(text("The contact form is broken again"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "start" });
    expect(store.textOptOuts.has(janePhone)).toBe(false);
    expect(store.tickets.size).toBe(1);
    expect(sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
  });

  it("answers HELP with a short contact message and creates no Ticket", async () => {
    const { desk, store, sms } = setup();

    const result = await desk.receiveClientText(text("HELP"));

    expect(result).toEqual({ status: "carrier_keyword", keyword: "help" });
    expect(store.tickets.size).toBe(0);
    expect(sms.sent).toEqual([{ to: janePhone, body: TEXT_HELP_REPLY }]);
  });

  it("records opt-outs from numbers not saved to any client", async () => {
    const { desk, store, sms } = setup();
    const stranger = "+14785550999";

    await desk.receiveClientText(text("STOP", stranger));
    await desk.receiveClientText(text("HELP", stranger));

    expect(store.textOptOuts.has(stranger)).toBe(true);
    expect(store.tickets.size).toBe(0);
    expect(sms.sent).toEqual([]);
  });

  it("doesn't join a recent Ticket with a keyword", async () => {
    const { desk, store } = setup();
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");

    await desk.receiveClientText(text("STOP"));
    await desk.receiveClientText(text("START"));
    await desk.receiveClientText(text("HELP"));

    expect(store.messagesFor(opened.ticket.id)).toEqual([]);
  });
});

describe("ticket desk: Client setup welcome text", () => {
  it("welcomes a newly saved number once", async () => {
    const { desk, sms } = setup();

    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "sent" });
    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "already_sent" });

    expect(sms.sent).toEqual([{ to: janePhone, body: WELCOME_TEXT }]);
    expect(WELCOME_TEXT).toBe(
      "This is Kyle's business line. Text here anytime and I'll track it. Reply STOP to opt out.",
    );
  });

  it("lets Kyle resend the welcome text", async () => {
    const { desk, sms } = setup();
    await desk.welcomeContactNumber(janePhone);

    expect(await desk.resendWelcomeText(janePhone)).toEqual({ status: "sent" });

    expect(sms.sent).toEqual([
      { to: janePhone, body: WELCOME_TEXT },
      { to: janePhone, body: WELCOME_TEXT },
    ]);
  });

  it("never welcomes an opted-out number, even on resend", async () => {
    const { desk, sms } = setup();
    await desk.receiveClientText(text("STOP"));

    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "opted_out" });
    expect(await desk.resendWelcomeText(janePhone)).toEqual({ status: "opted_out" });
    expect(sms.sent).toEqual([]);
  });

  it("doesn't count a welcome as sent while texting is off or failing", async () => {
    const { desk, sms } = setup();

    sms.disabled = true;
    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "not_sent" });
    sms.disabled = false;
    sms.failing = true;
    expect(await desk.welcomeContactNumber(janePhone)).toEqual({ status: "not_sent" });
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
    return world;
  }

  it("gets no welcome text, and it isn't counted as sent", async () => {
    const { desk, store, sms } = setupTextingOff();

    expect(await desk.welcomeContactNumber("+14785550102")).toEqual({ status: "texting_off" });
    expect(await desk.resendWelcomeText("+14785550102")).toEqual({ status: "texting_off" });

    expect(sms.sent).toEqual([]);
    expect(store.welcomeTexts.has("+14785550102")).toBe(false);
  });

  it("gets Kyle's replies by email instead of text, and no acknowledgement", async () => {
    const { desk, sms, mailer } = setupTextingOff();
    const opened = await desk.receiveClientText(text("The form is broken", "+14785550102"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");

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
