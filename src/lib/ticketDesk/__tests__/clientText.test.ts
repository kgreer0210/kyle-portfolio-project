import { describe, expect, it } from "vitest";
import { createTestDesk, testAdminEmail, testSiteUrl } from "@/lib/ticketDesk/testing";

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
function text(body: string, overrides: { from?: string; providerMessageId?: string } = {}) {
  sid += 1;
  return {
    from: overrides.from ?? janePhone,
    body,
    providerMessageId: overrides.providerMessageId ?? `SMin${sid}`,
    mediaCount: 0,
  };
}

// Where a client's text lands (a Ticket or the Inbox) is in inboxIntake.test.ts.
describe("ticket desk: client text to the Business number", () => {
  it("never turns STOP, START or HELP into a Ticket or a Pending text", async () => {
    const { desk, store, sms } = setup();

    for (const keyword of ["STOP", "stop ", "Start", "HELP", "unsubscribe"]) {
      expect(await desk.receiveClientText(text(keyword))).toMatchObject({
        status: "carrier_keyword",
      });
    }

    expect(store.tickets.size).toBe(0);
    expect(store.conversationMessages).toEqual([]);
    // Twilio answers keywords, not the desk (see textOptOut.test.ts).
    expect(sms.sent).toEqual([]);
  });

  it("never opens a Ticket for a number not saved to any client", async () => {
    const { desk, store, sms } = setup();

    const result = await desk.receiveClientText(text("Hi, is this Kyle?", { from: "+14785550999" }));

    // It becomes an Unmatched text instead (see unmatchedText.test.ts).
    expect(result).toMatchObject({ status: "unmatched" });
    expect(store.tickets.size).toBe(0);
    expect(store.conversationMessages).toEqual([]);
    expect(sms.sent.filter((message) => message.to === "+14785550999")).toEqual([]);
  });

  it("notes an image texted with the message", async () => {
    const { desk, store } = setup();

    await desk.receiveClientText({ ...text(""), mediaCount: 1 });

    expect(store.conversationFor("org-1")).toEqual([
      expect.objectContaining({ body: "[image received]", pendingState: "pending" }),
    ]);
  });
});

describe("ticket desk: Kyle replies to a Text Ticket", () => {
  it("sends Kyle's public reply to the client as a text, not an email", async () => {
    const { desk, store, sms, mailer } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    sms.sent.length = 0;

    const result = await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it — fixed by tonight.",
      channel: "portal",
      visibility: "public",
    });

    expect(result.status).toBe("posted");
    expect(sms.sent).toEqual([{ to: janePhone, body: "On it — fixed by tonight.", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` }]);
    expect(mailer.sentOf("reply")).toEqual([]);
  });

  it("texts the number that most recently wrote about the Ticket", async () => {
    const { desk, store, sms } = setup();
    store.addContactPhone({ organizationId: "org-1", contactName: "Bob", phoneE164: "+14785550102" });
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    await desk.receiveClientText(text("Jane asked me to follow up", { from: "+14785550102" }));
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "Thanks Bob.",
      channel: "portal",
      visibility: "public",
    });

    expect(sms.sent).toEqual([{ to: "+14785550102", body: "Thanks Bob.", statusCallbackUrl: `${testSiteUrl}/api/twilio/status` }]);
  });

  it("never texts internal notes", async () => {
    const { desk, store, sms } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "Internal: check the SMTP logs.",
      channel: "portal",
      visibility: "internal",
    });

    expect(sms.sent).toEqual([]);
  });

  it("keeps the reply when the text fails to send", async () => {
    const { desk, store, sms } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    sms.failing = true;

    const result = await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(result.status).toBe("posted");
    expect(store.messagesFor(opened.ticket.id).map((message) => message.body)).toContain("On it.");
  });

  it("emails instead when the number that texted is no longer saved to the client", async () => {
    const { desk, store, sms, mailer } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    // Jane leaves Acme; Kyle removes her number in Client setup.
    store.contactPhones.splice(store.contactPhones.findIndex((p) => p.phoneE164 === janePhone), 1);
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });
    await desk.setTicketState({ ticketId: opened.ticket.id, status: "done", actorId: kyle.id });

    expect(sms.sent).toEqual([]);
    expect(mailer.sentOf("reply")).toEqual([expect.objectContaining({ to: ["jane@acme.com"], body: "On it." })]);
    expect(mailer.sentOf("done")).toEqual([expect.objectContaining({ to: ["jane@acme.com"] })]);
  });

  it("never texts a number that is now saved to another client", async () => {
    const { desk, store, sms, mailer } = setup();
    store.addOrganization({ id: "org-2", name: "Globex", memberEmails: ["ops@globex.com"] });
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    // The number now belongs to a Globex contact.
    const saved = store.contactPhones.find((p) => p.phoneE164 === janePhone);
    if (!saved) throw new Error("expected Jane's number");
    saved.organizationId = "org-2";
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "Acme's fix is live.",
      channel: "portal",
      visibility: "public",
    });
    await desk.setTicketState({ ticketId: opened.ticket.id, status: "done", actorId: kyle.id });

    expect(sms.sent).toEqual([]);
    // Acme's contacts hear about Acme's Ticket; Globex hears nothing.
    expect(mailer.sent.flatMap((email) => email.to)).toEqual(["jane@acme.com", "jane@acme.com"]);
  });

  it("emails instead when texting is turned off for the number", async () => {
    const { desk, store, sms, mailer } = setup();
    const opened = { ticket: store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone }) };
    const saved = store.contactPhones.find((p) => p.phoneE164 === janePhone);
    if (!saved) throw new Error("expected Jane's number");
    saved.textingEnabled = false;
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(sms.sent).toEqual([]);
    expect(mailer.sentOf("reply")).toHaveLength(1);
  });

  it("still emails replies on Portal Tickets", async () => {
    const { desk, store, sms, mailer } = setup();
    const portal = store.seedTicket({ organizationId: "org-1", channel: "portal" });

    await desk.recordKyleReply({
      ticketId: portal.id,
      author: kyle,
      body: "Looking now.",
      channel: "portal",
      visibility: "public",
    });

    expect(sms.sent).toEqual([]);
    expect(mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"] }),
    ]);
  });
});
