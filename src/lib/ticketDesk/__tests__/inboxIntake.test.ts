import { describe, expect, it } from "vitest";
import { createTestDesk, testKylePhone, testSiteUrl } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan" });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

let sid = 0;
function text(body: string, overrides: { from?: string; providerMessageId?: string } = {}) {
  sid += 1;
  return {
    from: overrides.from ?? janePhone,
    body,
    providerMessageId: overrides.providerMessageId ?? `SMinbox${sid}`,
    mediaCount: 0,
  };
}

describe("ticket desk: a client text lands in the Inbox", () => {
  it("becomes a Pending text when the client has no Open or Waiting Ticket", async () => {
    const { desk, store } = setup();

    const result = await desk.receiveClientText(text("got it, thanks"));

    expect(result).toMatchObject({ status: "pending", organizationId: "org-1" });
    expect(store.tickets.size).toBe(0);
    expect(store.conversationFor("org-1")).toEqual([
      expect.objectContaining({
        direction: "in",
        body: "got it, thanks",
        fromNumber: janePhone,
        pendingState: "pending",
        ticketId: null,
        ticketMessageId: null,
      }),
    ]);
  });

  it("joins the client's Open Ticket as a public client message", async () => {
    const { desk, store, clock } = setup();
    const open = store.seedTicket({ organizationId: "org-1", channel: "portal", status: "open" });

    const result = await desk.receiveClientText(text("Also the footer link is wrong"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: open.id } });
    const [message] = store.messagesFor(open.id);
    expect(message).toMatchObject({
      visibility: "public",
      channel: "text",
      authorId: null,
      body: "Also the footer link is wrong",
    });
    expect(store.tickets.get(open.id)?.lastActivityAt).toBe(clock.now().toISOString());
    expect(store.conversationFor("org-1")).toEqual([
      expect.objectContaining({
        direction: "in",
        body: "Also the footer link is wrong",
        pendingState: null,
        ticketId: open.id,
        ticketMessageId: message.id,
      }),
    ]);
  });

  it("joins a Waiting-on-client Ticket and puts it back to Open", async () => {
    const { desk, store } = setup();
    const waiting = store.seedTicket({ organizationId: "org-1", channel: "text", status: "waiting_on_client" });

    const result = await desk.receiveClientText(text("Here's the login you asked for"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: waiting.id } });
    expect(store.tickets.get(waiting.id)?.status).toBe("open");
  });

  it("joins the most recently active of the client's Open and Waiting Tickets", async () => {
    const { desk, store } = setup();
    store.seedTicket({ organizationId: "org-1", status: "open", lastActivityAt: "2026-11-20T10:00:00.000Z" });
    const recent = store.seedTicket({
      organizationId: "org-1",
      status: "waiting_on_client",
      lastActivityAt: "2026-11-25T10:00:00.000Z",
    });
    store.seedTicket({ organizationId: "org-1", status: "done", lastActivityAt: "2026-12-02T14:00:00.000Z" });

    const result = await desk.receiveClientText(text("Any update?"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: recent.id } });
  });

  it("never joins or reopens a Done Ticket, however recent: the text is pending", async () => {
    const { desk, store } = setup();
    const done = store.seedTicket({
      organizationId: "org-1",
      channel: "text",
      status: "done",
      doneAt: "2026-12-02T14:59:00.000Z",
      lastActivityAt: "2026-12-02T14:59:00.000Z",
    });

    const result = await desk.receiveClientText(text("thanks!"));

    expect(result).toMatchObject({ status: "pending" });
    expect(store.tickets.get(done.id)).toMatchObject({ status: "done", doneAt: "2026-12-02T14:59:00.000Z" });
    expect(store.messagesFor(done.id)).toEqual([]);
    expect(store.conversationFor("org-1")).toEqual([
      expect.objectContaining({ body: "thanks!", pendingState: "pending", ticketId: null }),
    ]);
  });

  it("groups follow-up texts with the pending one", async () => {
    const { desk, store } = setup();

    await desk.receiveClientText(text("Quick question"));
    await desk.receiveClientText(text("Can you call me?"));

    const texts = store.conversationFor("org-1");
    expect(texts.map((entry) => [entry.body, entry.pendingState])).toEqual([
      ["Quick question", "pending"],
      ["Can you call me?", "pending"],
    ]);
    expect(texts[0].pendingGroupId).not.toBeNull();
    expect(texts[1].pendingGroupId).toBe(texts[0].pendingGroupId);
  });

  it("gives a client with two saved numbers one conversation and one pending group", async () => {
    const { desk, store } = setup();
    store.addContactPhone({ organizationId: "org-1", contactName: "Sam", phoneE164: "+14785550102" });

    await desk.receiveClientText(text("From Jane"));
    await desk.receiveClientText(text("From Sam", { from: "+14785550102" }));

    const texts = store.conversationFor("org-1");
    expect(texts.map((entry) => entry.fromNumber)).toEqual([janePhone, "+14785550102"]);
    expect(new Set(texts.map((entry) => entry.conversationId)).size).toBe(1);
    expect(texts[1].pendingGroupId).toBe(texts[0].pendingGroupId);
  });

  it("keeps each client's conversation apart", async () => {
    const { desk, store } = setup();
    store.addOrganization({ id: "org-2", name: "Globex" });
    store.addContactPhone({ organizationId: "org-2", contactName: "Hank", phoneE164: "+14785550103" });

    await desk.receiveClientText(text("From Acme"));
    await desk.receiveClientText(text("From Globex", { from: "+14785550103" }));

    const [acme] = store.conversationFor("org-1");
    const [globex] = store.conversationFor("org-2");
    expect(acme.conversationId).not.toBe(globex.conversationId);
    expect(acme.pendingGroupId).not.toBe(globex.pendingGroupId);
  });

  it("sends the client no automated reply, pending or joined", async () => {
    const { desk, store, sms } = setup();

    await desk.receiveClientText(text("got it, thanks"));
    store.seedTicket({ organizationId: "org-1", status: "open" });
    await desk.receiveClientText(text("one more thing"));

    expect(sms.sent.filter((message) => message.to === janePhone)).toEqual([]);
  });

  it("does nothing twice for a retried webhook", async () => {
    const { desk, store, sms } = setup();
    const first = text("got it, thanks", { providerMessageId: "SMretry" });

    await desk.receiveClientText(first);
    const retry = await desk.receiveClientText(first);

    expect(retry).toEqual({ status: "duplicate" });
    expect(store.conversationFor("org-1")).toHaveLength(1);
    expect(store.relayAlerts).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
  });

  it("does not post a retried joining text twice", async () => {
    const { desk, store } = setup();
    const open = store.seedTicket({ organizationId: "org-1", status: "open" });
    const first = text("Also the footer", { providerMessageId: "SMretry2" });

    await desk.receiveClientText(first);
    expect(await desk.receiveClientText(first)).toEqual({ status: "duplicate" });

    expect(store.messagesFor(open.id)).toHaveLength(1);
    expect(store.conversationFor("org-1")).toHaveLength(1);
  });

  it("writes nothing when interrupted, and the replay does the work", async () => {
    const { desk, store } = setup();
    const first = text("got it, thanks", { providerMessageId: "SMinterrupted" });
    store.interruptNextIntake = true;

    await expect(desk.receiveClientText(first)).rejects.toThrow();
    expect(store.inboundTexts).toEqual([]);
    expect(store.conversationFor("org-1")).toEqual([]);

    expect(await desk.receiveClientText(first)).toMatchObject({ status: "pending" });
    expect(store.conversationFor("org-1")).toHaveLength(1);
  });
});

describe("ticket desk: a client text is decided when it is written, not when it was read", () => {
  /** Run `change` once, right after the desk's next lookup of Jane's number. */
  function afterLookup(world: ReturnType<typeof setup>, change: () => Promise<void> | void) {
    const lookup = world.store.findContactByPhone.bind(world.store);
    let done = false;
    world.store.findContactByPhone = async (phone) => {
      const found = await lookup(phone);
      if (!done && phone === janePhone) {
        done = true;
        await change();
      }
      return found;
    };
  }

  it("joins a Ticket opened between the lookup and the write, instead of going pending", async () => {
    const world = setup();
    let opened = "";
    afterLookup(world, () => {
      opened = world.store.seedTicket({ organizationId: "org-1", status: "open" }).id;
    });

    const result = await world.desk.receiveClientText(text("The form is broken"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: opened } });
    expect(world.store.conversationFor("org-1").filter((entry) => entry.pendingState === "pending")).toEqual([]);
  });

  it("goes pending when the Ticket it would have joined was closed in between", async () => {
    const world = setup();
    const open = world.store.seedTicket({ organizationId: "org-1", status: "open" });
    afterLookup(world, async () => {
      await world.store.updateTicket(open.id, { status: "done", doneAt: "2026-12-02T14:59:00.000Z" });
    });

    const result = await world.desk.receiveClientText(text("thanks!"));

    expect(result).toMatchObject({ status: "pending" });
    expect(world.store.messagesFor(open.id)).toEqual([]);
  });

  it("puts two close texts from two of the client's numbers in one pending group", async () => {
    const world = setup();
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Sam", phoneE164: "+14785550102" });
    afterLookup(world, async () => {
      expect(await world.desk.receiveClientText(text("From Sam", { from: "+14785550102" }))).toMatchObject({
        status: "pending",
      });
    });

    await world.desk.receiveClientText(text("From Jane"));

    const texts = world.store.conversationFor("org-1");
    expect(texts.map((entry) => entry.body)).toEqual(["From Sam", "From Jane"]);
    expect(texts[1].pendingGroupId).toBe(texts[0].pendingGroupId);
  });

  it("routes a text whose number was removed in between as an Unmatched text", async () => {
    const world = setup();
    afterLookup(world, () => world.store.removeContactPhone(janePhone));

    const result = await world.desk.receiveClientText(text("Synthetic private text"));

    expect(result.status).toBe("unmatched");
    expect(world.store.conversationFor("org-1")).toEqual([]);
    expect(world.store.unmatchedTexts.map((entry) => entry.body)).toEqual(["Synthetic private text"]);
  });

  it("routes a text whose number moved to another client into that client's conversation", async () => {
    const world = setup();
    world.store.addOrganization({ id: "org-2", name: "Globex" });
    const acmeTicket = world.store.seedTicket({ organizationId: "org-1", status: "open" });
    afterLookup(world, () => {
      world.store.removeContactPhone(janePhone);
      world.store.addContactPhone({ organizationId: "org-2", contactName: "Jane", phoneE164: janePhone });
    });

    const result = await world.desk.receiveClientText(text("Synthetic private text"));

    expect(result).toMatchObject({ status: "pending", organizationId: "org-2" });
    expect(world.store.messagesFor(acmeTicket.id)).toEqual([]);
    expect(world.store.conversationFor("org-1")).toEqual([]);
    expect(world.store.conversationFor("org-2")).toHaveLength(1);
  });

  it("throws, writing nothing, if the number keeps changing, so Twilio retries", async () => {
    const world = setup();
    world.store.addOrganization({ id: "org-2", name: "Globex" });
    const lookup = world.store.findContactByPhone.bind(world.store);
    let owner = "org-1";
    world.store.findContactByPhone = async (phone) => {
      const found = await lookup(phone);
      owner = owner === "org-1" ? "org-2" : "org-1";
      world.store.removeContactPhone(janePhone);
      world.store.addContactPhone({ organizationId: owner, contactName: "Jane", phoneE164: janePhone });
      return found;
    };

    await expect(world.desk.receiveClientText(text("Synthetic text"))).rejects.toThrow();
    expect(world.store.inboundTexts).toEqual([]);
    expect(world.store.conversationMessages).toEqual([]);
  });
});

describe("ticket desk: Kyle's alert about a client text", () => {
  it("names the client and contact, quotes the text and links to the conversation when pending", async () => {
    const { desk, sms, store } = setup();

    await desk.receiveClientText(text("got it, thanks"));

    expect(sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `[Acme · Jane Doe] got it, thanks\n${testSiteUrl}/admin/inbox/org-1`,
      },
    ]);
    expect(store.relayAlerts).toEqual([
      expect.objectContaining({ ticketId: null, conversationMessageId: store.conversationFor("org-1")[0].id }),
    ]);
  });

  it("names the Ticket and links to it when the text joined one", async () => {
    const { desk, sms, store } = setup();
    const open = store.seedTicket({ organizationId: "org-1", status: "open" });

    await desk.receiveClientText(text("Also the footer link is wrong"));

    expect(sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `[#${open.number} Acme · Jane Doe] Also the footer link is wrong\n${testSiteUrl}/admin/tickets/${open.id}`,
      },
    ]);
    expect(store.relayAlerts).toEqual([
      expect.objectContaining({ ticketId: open.id, messageId: store.messagesFor(open.id)[0].id }),
    ]);
  });

  it("quotes about 80 characters of a long text, on one line", async () => {
    const { desk, sms } = setup();
    const long = `Line one\n${"word ".repeat(40)}`;

    await desk.receiveClientText(text(long));

    const [alert] = sms.sent;
    const excerpt = alert.body.split("\n")[0].replace("[Acme · Jane Doe] ", "");
    expect(excerpt.length).toBeGreaterThan(75);
    expect(excerpt.length).toBeLessThanOrEqual(80);
    expect(excerpt.startsWith("Line one word word")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("still alerts for a text that joins an open Logged ticket", async () => {
    const { desk, sms, store } = setup();
    const logged = store.seedTicket({ organizationId: "org-1", channel: "logged", status: "open" });

    await desk.receiveClientText(text("Following up by text"));

    expect(sms.sent.map((message) => message.body)).toEqual([
      `[#${logged.number} Acme · Jane Doe] Following up by text\n${testSiteUrl}/admin/tickets/${logged.id}`,
    ]);
  });

  it("shows only the number and a link for an Unmatched text, never its words", async () => {
    const { desk, sms } = setup();

    await desk.receiveClientText(text("Synthetic secret words", { from: "+14785550999" }));

    expect(sms.sent).toEqual([
      { to: testKylePhone, body: `[unknown] +14785550999\n${testSiteUrl}/admin/tickets/unmatched` },
    ]);
  });

  it("sends no alert without Kyle's phone, and still records the text", async () => {
    const world = createTestDesk({ kylePersonalPhone: null });
    world.store.addOrganization({ id: "org-1", name: "Acme" });
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });

    expect(await world.desk.receiveClientText(text("hello"))).toMatchObject({ status: "pending" });
    expect(world.sms.sent).toEqual([]);
    expect(world.store.conversationFor("org-1")).toHaveLength(1);
  });

  it("never routes a Relay reply to a pending text's alert", async () => {
    const { desk, sms, store } = setup();
    store.seedTicket({ organizationId: "org-1", status: "done" });
    await desk.receiveClientText(text("got it, thanks"));
    sms.sent.length = 0;

    const reply = await desk.receiveRelayReply({ body: "You're welcome!", providerMessageId: "SMkyle1" });

    expect(reply).toEqual({ status: "rejected", reason: "pending_text" });
    expect(sms.sent.map((message) => message.to)).toEqual([testKylePhone]);
    expect(store.messages).toEqual([]);
  });
});
