import { describe, expect, it } from "vitest";
import { TEXT_ACKNOWLEDGEMENT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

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

describe("ticket desk: client text to the Business number", () => {
  it("opens a Text Ticket from a first text and sends one acknowledgement", async () => {
    const { desk, store, sms, clock } = setup();

    const result = await desk.receiveClientText(text("The contact form is broken again"));

    expect(result.status).toBe("opened");
    const tickets = [...store.tickets.values()];
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({
      organizationId: "org-1",
      channel: "text",
      status: "open",
      createdBy: null,
      title: "The contact form is broken again",
      description: "The contact form is broken again",
      lastActivityAt: clock.now().toISOString(),
    });
    expect(sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
  });

  it("joins a follow-up within 3 days to the Ticket, with no acknowledgement", async () => {
    const { desk, store, sms, clock, mailer } = setup();
    const first = await desk.receiveClientText(text("The contact form is broken again"));
    if (first.status !== "opened") throw new Error("expected a new Ticket");

    clock.set("2026-12-04T14:00:00.000Z"); // 47 hours later
    const result = await desk.receiveClientText(text("Also the footer link is wrong"));

    expect(result.status).toBe("joined");
    expect(store.tickets.size).toBe(1);
    expect(store.messagesFor(first.ticket.id)).toEqual([
      expect.objectContaining({
        visibility: "public",
        channel: "text",
        authorId: null,
        isSystem: false,
        body: "Also the footer link is wrong",
      }),
    ]);
    expect(store.tickets.get(first.ticket.id)?.lastActivityAt).toBe("2026-12-04T14:00:00.000Z");
    // One acknowledgement to the client; Kyle's phone hears about the new message.
    expect(sms.sent.filter((message) => message.to === janePhone)).toHaveLength(1);
    expect(sms.sent.at(-1)).toEqual({
      to: testKylePhone,
      body: `[#${first.ticket.number} Acme] Also the footer link is wrong`,
    });
    expect(mailer.sent).toEqual([]);
  });

  it("joins a follow-up to a Waiting-on-client Ticket and reopens it", async () => {
    const { desk, store, clock } = setup();
    const waiting = store.seedTicket({
      organizationId: "org-1",
      channel: "text",
      status: "waiting_on_client",
      lastActivityAt: "2026-12-01T09:00:00.000Z",
    });

    const result = await desk.receiveClientText(text("Here's the login you asked for"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: waiting.id } });
    expect(store.tickets.get(waiting.id)).toMatchObject({
      status: "open",
      lastActivityAt: clock.now().toISOString(),
    });
  });

  it("opens a new Ticket when the latest one has been quiet for over 3 days", async () => {
    const { desk, store, sms } = setup();
    const old = store.seedTicket({
      organizationId: "org-1",
      channel: "text",
      status: "open",
      lastActivityAt: "2026-11-29T14:59:00.000Z", // 3 days and a minute ago
    });

    const result = await desk.receiveClientText(text("New thing: update the hours"));

    expect(result.status).toBe("opened");
    expect(store.tickets.size).toBe(2);
    expect(store.messagesFor(old.id)).toEqual([]);
    expect(sms.sent).toEqual([{ to: janePhone, body: TEXT_ACKNOWLEDGEMENT }]);
  });

  it("reopens a Done Ticket when the client texts within 3 days", async () => {
    const { desk, store, sms } = setup();
    const done = store.seedTicket({
      organizationId: "org-1",
      channel: "text",
      status: "done",
      doneAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
    });

    const result = await desk.receiveClientText(text("It's still broken"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: done.id } });
    expect(store.tickets.get(done.id)).toMatchObject({ status: "open", doneAt: null });
    expect(store.tickets.size).toBe(1);
    // No acknowledgement to the client; only Kyle's Relay alert.
    expect(sms.sent.map((message) => message.to)).toEqual([testKylePhone]);
  });

  it("ignores a retried webhook with the same provider message ID", async () => {
    const { desk, store, sms } = setup();
    const first = text("The contact form is broken again", { providerMessageId: "SMdup" });

    await desk.receiveClientText(first);
    const retry = await desk.receiveClientText(first);

    expect(retry.status).toBe("duplicate");
    expect(store.tickets.size).toBe(1);
    expect(sms.sent).toHaveLength(1);
  });

  it("ignores a retried follow-up so it joins only once", async () => {
    const { desk, store } = setup();
    const opened = await desk.receiveClientText(text("Form broken"));
    const followUp = text("Also the footer", { providerMessageId: "SMdup2" });

    await desk.receiveClientText(followUp);
    expect(await desk.receiveClientText(followUp)).toEqual({ status: "duplicate" });

    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    expect(store.messagesFor(opened.ticket.id)).toHaveLength(1);
  });

  it("never turns STOP, START or HELP into a Ticket", async () => {
    const { desk, store, sms } = setup();

    for (const keyword of ["STOP", "stop ", "Start", "HELP", "unsubscribe"]) {
      expect(await desk.receiveClientText(text(keyword))).toMatchObject({
        status: "carrier_keyword",
      });
    }

    expect(store.tickets.size).toBe(0);
    // Twilio answers keywords, not the desk (see textOptOut.test.ts).
    expect(sms.sent).toEqual([]);
  });

  it("never opens a Ticket for a number not saved to any client", async () => {
    const { desk, store, sms } = setup();

    const result = await desk.receiveClientText(text("Hi, is this Kyle?", { from: "+14785550999" }));

    // It becomes an Unmatched text instead (see unmatchedText.test.ts).
    expect(result).toMatchObject({ status: "unmatched" });
    expect(store.tickets.size).toBe(0);
    expect(sms.sent.filter((message) => message.to === "+14785550999")).toEqual([]);
  });

  it("triages a Text Ticket and alerts Kyle, as for a Portal Ticket", async () => {
    const { desk, store, sms, triage } = setup();

    const result = await desk.receiveClientText(text("The contact form is broken again"));
    if (result.status !== "opened") throw new Error("expected a new Ticket");
    await result.followUp();

    expect(triage.requests).toEqual([
      expect.objectContaining({ billingType: "monthly_plan", attachmentNames: [] }),
    ]);
    expect(store.tickets.get(result.ticket.id)).toMatchObject({
      priority: "high",
      category: "website",
    });
    expect(sms.sent.at(-1)).toEqual({
      to: testKylePhone,
      body: `[#${result.ticket.number} Acme] The contact form is broken again`,
    });
  });

  it("notes an image texted with the message", async () => {
    const { desk, store } = setup();

    const result = await desk.receiveClientText({ ...text(""), mediaCount: 1 });

    if (result.status !== "opened") throw new Error("expected a new Ticket");
    expect(store.tickets.get(result.ticket.id)).toMatchObject({
      title: "Text message",
      description: "[image received]",
    });
  });
});

describe("ticket desk: Kyle replies to a Text Ticket", () => {
  it("sends Kyle's public reply to the client as a text, not an email", async () => {
    const { desk, sms, mailer } = setup();
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    sms.sent.length = 0;

    const result = await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "On it — fixed by tonight.",
      channel: "portal",
      visibility: "public",
    });

    expect(result.status).toBe("posted");
    expect(sms.sent).toEqual([{ to: janePhone, body: "On it — fixed by tonight." }]);
    expect(mailer.sentOf("reply")).toEqual([]);
  });

  it("texts the number that most recently wrote about the Ticket", async () => {
    const { desk, store, sms } = setup();
    store.addContactPhone({ organizationId: "org-1", contactName: "Bob", phoneE164: "+14785550102" });
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
    await desk.receiveClientText(text("Jane asked me to follow up", { from: "+14785550102" }));
    sms.sent.length = 0;

    await desk.recordKyleReply({
      ticketId: opened.ticket.id,
      author: kyle,
      body: "Thanks Bob.",
      channel: "portal",
      visibility: "public",
    });

    expect(sms.sent).toEqual([{ to: "+14785550102", body: "Thanks Bob." }]);
  });

  it("never texts internal notes", async () => {
    const { desk, sms } = setup();
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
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
    const { desk, sms, store } = setup();
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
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
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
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
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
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
    const opened = await desk.receiveClientText(text("The contact form is broken again"));
    if (opened.status !== "opened") throw new Error("expected a new Ticket");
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

describe("ticket desk: a number removed or moved while its text is routed", () => {
  function withGlobex() {
    const world = setup();
    world.store.addOrganization({ id: "org-2", name: "Globex", memberEmails: ["hank@globex.com"] });
    return world;
  }

  /** Run `change` once, right after the desk's next lookup of Jane's number. */
  function afterLookup(world: ReturnType<typeof setup>, change: () => void) {
    const lookup = world.store.findContactByPhone.bind(world.store);
    let done = false;
    world.store.findContactByPhone = async (phone) => {
      const found = await lookup(phone);
      if (!done && phone === janePhone) {
        done = true;
        change();
      }
      return found;
    };
  }

  it("a joining text whose number was removed becomes an Unmatched text, not Acme's message", async () => {
    const world = withGlobex();
    const first = await world.desk.receiveClientText(text("The contact form is broken again"));
    if (first.status !== "opened") throw new Error("expected a new Ticket");
    afterLookup(world, () => world.store.removeContactPhone(janePhone));

    const result = await world.desk.receiveClientText(text("Synthetic private follow-up"));

    expect(result.status).toBe("unmatched");
    expect(world.store.messagesFor(first.ticket.id).map((m) => m.body)).not.toContain(
      "Synthetic private follow-up",
    );
    expect(world.store.unmatchedTexts.map((u) => u.body)).toEqual(["Synthetic private follow-up"]);
  });

  it("a joining text whose number moved to another client goes to that client", async () => {
    const world = withGlobex();
    const first = await world.desk.receiveClientText(text("The contact form is broken again"));
    if (first.status !== "opened") throw new Error("expected a new Ticket");
    afterLookup(world, () => {
      world.store.removeContactPhone(janePhone);
      world.store.addContactPhone({ organizationId: "org-2", contactName: "Jane", phoneE164: janePhone });
    });

    const result = await world.desk.receiveClientText(text("Synthetic private follow-up"));

    expect(result).toMatchObject({ status: "opened", ticket: { organizationId: "org-2" } });
    expect(world.store.messagesFor(first.ticket.id)).toEqual([]);
    expect(world.store.unmatchedTexts).toEqual([]);
  });

  it("an opening text whose number moved opens the Ticket for the new client only", async () => {
    const world = withGlobex();
    afterLookup(world, () => {
      world.store.removeContactPhone(janePhone);
      world.store.addContactPhone({ organizationId: "org-2", contactName: "Jane", phoneE164: janePhone });
    });

    const result = await world.desk.receiveClientText(text("Synthetic new request"));

    expect(result).toMatchObject({ status: "opened", ticket: { organizationId: "org-2" } });
    expect([...world.store.tickets.values()].map((t) => t.organizationId)).toEqual(["org-2"]);
    expect(world.store.inboundTexts).toHaveLength(1);
  });

  it("an opening text whose number was removed becomes an Unmatched text", async () => {
    const world = withGlobex();
    afterLookup(world, () => world.store.removeContactPhone(janePhone));

    const result = await world.desk.receiveClientText(text("Synthetic new request"));

    expect(result.status).toBe("unmatched");
    expect(world.store.tickets.size).toBe(0);
    expect(world.sms.sent.filter((m) => m.to === janePhone)).toEqual([]);
  });

  it("throws, writing nothing, if the number keeps changing, so the provider retries", async () => {
    const world = withGlobex();
    const lookup = world.store.findContactByPhone.bind(world.store);
    let owner = "org-1";
    world.store.findContactByPhone = async (phone) => {
      const found = await lookup(phone);
      // Every lookup is stale by the time of the write.
      owner = owner === "org-1" ? "org-2" : "org-1";
      world.store.removeContactPhone(janePhone);
      world.store.addContactPhone({ organizationId: owner, contactName: "Jane", phoneE164: janePhone });
      return found;
    };

    await expect(world.desk.receiveClientText(text("Synthetic new request"))).rejects.toThrow();
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.inboundTexts).toEqual([]);
  });
});

describe("ticket desk: two texts arriving together open one Ticket", () => {
  /**
   * Text A reads the client's latest Ticket (none recent), then, before it
   * writes, text B is routed all the way through. A then decides from its
   * stale read.
   */
  async function race(secondFrom: string) {
    const world = setup();
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Sam", phoneE164: "+14785550102" });
    const read = world.store.findLatestTicket.bind(world.store);
    let interleaved = false;
    world.store.findLatestTicket = async (organizationId) => {
      const latest = await read(organizationId);
      if (!interleaved) {
        interleaved = true;
        const second = await world.desk.receiveClientText(text("Also the footer link is dead", { from: secondFrom }));
        expect(second.status).toBe("opened");
      }
      return latest;
    };

    const first = await world.desk.receiveClientText(text("The contact form is broken"));
    return { world, first };
  }

  for (const [label, from] of [
    ["the same number", janePhone],
    ["another of the client's numbers", "+14785550102"],
  ] as const) {
    it(`joins the Ticket the other text opened, from ${label}`, async () => {
      const { world, first } = await race(from);

      const tickets = [...world.store.tickets.values()];
      expect(tickets).toHaveLength(1);
      expect(first).toMatchObject({ status: "joined", ticket: { id: tickets[0].id } });
      expect(world.store.messagesFor(tickets[0].id).map((message) => message.body)).toContain(
        "The contact form is broken",
      );
      // One acknowledgement, for the one Ticket.
      expect(world.sms.sent.filter((message) => message.body === TEXT_ACKNOWLEDGEMENT)).toHaveLength(1);
    });
  }
});
