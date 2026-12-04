import { describe, expect, it } from "vitest";
import { relayRejectionNotices } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

// Held texts (GLOSSARY.md, ADR-0003): a saved client's text that would open
// a new Ticket waits for Kyle instead.
const janePhone = "+14785550101";
const joePhone = "+14785550102";
const heldHint = "#ok to make a ticket, IGNORE to dismiss, or reply to answer";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: ["jane@acme.com"],
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Joe Doe", phoneE164: joePhone });
  return world;
}

let sid = 0;
function text(body: string, overrides: { from?: string; providerMessageId?: string; mediaCount?: number } = {}) {
  sid += 1;
  return {
    from: overrides.from ?? janePhone,
    body,
    providerMessageId: overrides.providerMessageId ?? `SMheld${sid}`,
    mediaCount: overrides.mediaCount ?? 0,
  };
}

describe("ticket desk: held texts at intake", () => {
  it("holds a text that would open a new Ticket and alerts only Kyle", async () => {
    const { desk, store, sms, mailer, triage, notion } = setup();

    const result = await desk.receiveClientText(text("got the announcement, thanks"));

    expect(result).toMatchObject({ status: "held", isNew: true });
    expect(store.tickets.size).toBe(0);
    expect(store.heldConversations).toEqual([
      expect.objectContaining({ organizationId: "org-1", state: "held", ticketId: null }),
    ]);
    const [conversation] = store.heldConversations;
    expect(store.heldTextsFor(conversation.id)).toEqual([
      expect.objectContaining({ fromNumber: janePhone, body: "got the announcement, thanks" }),
    ]);
    // Nothing to the client; one held-text alert to Kyle with its H number.
    expect(sms.sent).toEqual([
      {
        to: testKylePhone,
        body: `[held H${conversation.number} Acme] got the announcement, thanks\n${heldHint}`,
      },
    ]);
    expect(store.relayAlerts).toEqual([
      expect.objectContaining({ ticketId: null, heldConversationId: conversation.id }),
    ]);
    expect(mailer.sent).toEqual([]);
    expect(triage.requests).toEqual([]);
    expect(notion.tasks.size).toBe(0);
  });

  it("joins a Ticket active in the last 3 days exactly as before, even with a held conversation waiting", async () => {
    const { desk, store, sms } = setup();
    await desk.receiveClientText(text("thanks!"));
    const active = store.seedTicket({
      organizationId: "org-1",
      channel: "text",
      status: "open",
      lastActivityAt: "2026-12-02T14:00:00.000Z",
    });
    sms.sent.length = 0;

    const result = await desk.receiveClientText(text("Also the footer link is wrong"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: active.id } });
    expect(store.messagesFor(active.id).map((message) => message.body)).toEqual(["Also the footer link is wrong"]);
    expect(store.heldTexts).toHaveLength(1);
    expect(sms.sent).toEqual([
      { to: testKylePhone, body: `[#${active.number} Acme] Also the footer link is wrong` },
    ]);
  });

  it("holds a text when the client's latest Ticket has been quiet for over 3 days", async () => {
    const { desk, store } = setup();
    const old = store.seedTicket({
      organizationId: "org-1",
      channel: "text",
      lastActivityAt: "2026-11-29T14:59:00.000Z", // 3 days and a minute ago
    });

    const result = await desk.receiveClientText(text("New thing: update the hours"));

    expect(result.status).toBe("held");
    expect(store.tickets.size).toBe(1);
    expect(store.messagesFor(old.id)).toEqual([]);
  });

  it("adds later texts, from any of the client's numbers, to the waiting conversation and alerts each one", async () => {
    const { desk, store, sms, clock } = setup();
    const first = await desk.receiveClientText(text("got it"));
    if (first.status !== "held") throw new Error("expected a held text");
    const label = `H${first.conversation.number}`;

    clock.set("2026-12-05T09:00:00.000Z"); // days later: held texts never expire
    const second = await desk.receiveClientText(text("actually, can you change the hours?"));
    const third = await desk.receiveClientText(text("Joe here, Saturdays too", { from: joePhone }));

    expect(second).toMatchObject({ status: "held", isNew: false, conversation: { id: first.conversation.id } });
    expect(third).toMatchObject({ status: "held", isNew: false, conversation: { id: first.conversation.id } });
    expect(store.heldConversations).toHaveLength(1);
    expect(store.heldTextsFor(first.conversation.id).map((held) => [held.fromNumber, held.body])).toEqual([
      [janePhone, "got it"],
      [janePhone, "actually, can you change the hours?"],
      [joePhone, "Joe here, Saturdays too"],
    ]);
    expect(store.tickets.size).toBe(0);
    expect(sms.sent.map((message) => message.to)).toEqual([testKylePhone, testKylePhone, testKylePhone]);
    expect(sms.sent.map((message) => message.body.split("]")[0])).toEqual([
      `[held ${label} Acme`,
      `[held ${label} Acme`,
      `[held ${label} Acme`,
    ]);
    expect(store.relayAlerts.map((alert) => alert.heldConversationId)).toEqual([
      first.conversation.id,
      first.conversation.id,
      first.conversation.id,
    ]);
  });

  it("gives each client their own conversation and H number", async () => {
    const { desk, store } = setup();
    store.addOrganization({ id: "org-2", name: "Globex" });
    store.addContactPhone({ organizationId: "org-2", contactName: "Hank", phoneE164: "+14785550200" });

    const acme = await desk.receiveClientText(text("thanks"));
    const globex = await desk.receiveClientText(text("got it", { from: "+14785550200" }));

    if (acme.status !== "held" || globex.status !== "held") throw new Error("expected held texts");
    expect(acme.conversation.id).not.toBe(globex.conversation.id);
    expect(acme.conversation.number).not.toBe(globex.conversation.number);
    expect(globex.conversation).toMatchObject({ organizationId: "org-2", organizationName: "Globex" });
  });

  it("records a retried MessageSid once and alerts Kyle once", async () => {
    const { desk, store, sms } = setup();
    const first = text("got the announcement", { providerMessageId: "SMretry" });

    await desk.receiveClientText(first);
    const retry = await desk.receiveClientText(first);

    expect(retry).toEqual({ status: "duplicate" });
    expect(store.heldTexts).toHaveLength(1);
    expect(store.relayAlerts).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
  });

  it("leaves nothing behind when the intake is interrupted, so the retry holds it", async () => {
    const { desk, store, sms } = setup();
    const first = text("got the announcement", { providerMessageId: "SMcut" });
    store.interruptNextIntake = true;

    await expect(desk.receiveClientText(first)).rejects.toThrow();
    expect(store.heldConversations).toEqual([]);
    expect(store.inboundTexts).toEqual([]);

    expect(await desk.receiveClientText(first)).toMatchObject({ status: "held", isNew: true });
    expect(store.heldTexts).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
  });

  it("keeps the media marker in a held text's body", async () => {
    const { desk, store, sms } = setup();

    await desk.receiveClientText(text("see attached", { mediaCount: 2 }));

    expect(store.heldTexts[0].body).toBe("see attached\n\n[2 images received]");
    expect(sms.sent[0].body).toContain("see attached [2 images received]");
  });

  it("sends no alert, but still holds the text, when Kyle's phone isn't set", async () => {
    const world = createTestDesk({ kylePersonalPhone: null });
    world.store.addOrganization({ id: "org-1", name: "Acme" });
    world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: janePhone });

    expect(await world.desk.receiveClientText(text("thanks"))).toMatchObject({ status: "held" });
    expect(world.store.heldTexts).toHaveLength(1);
    expect(world.sms.sent).toEqual([]);
  });
});

describe("ticket desk: unchanged intake paths", () => {
  it("still makes an unknown number's text an Unmatched text", async () => {
    const { desk, store } = setup();

    const result = await desk.receiveClientText(text("Hi, is this Kyle?", { from: "+14785550999" }));

    expect(result.status).toBe("unmatched");
    expect(store.heldConversations).toEqual([]);
  });

  it("still handles carrier keywords as keywords", async () => {
    const { desk, store } = setup();

    expect(await desk.receiveClientText(text("STOP"))).toMatchObject({ status: "carrier_keyword" });
    expect(store.heldConversations).toEqual([]);
  });

  it("never holds a text from Kyle's personal phone", async () => {
    const { desk, store } = setup();

    expect(await desk.receiveClientText(text("#ok", { from: testKylePhone }))).toEqual({
      status: "personal_number",
    });
    expect(store.heldConversations).toEqual([]);
  });
});

describe("ticket desk: a number removed or moved while a held text is routed", () => {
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

  it("holds the text for the client the number moved to", async () => {
    const world = setup();
    world.store.addOrganization({ id: "org-2", name: "Globex" });
    afterLookup(world, () => {
      world.store.removeContactPhone(janePhone);
      world.store.addContactPhone({ organizationId: "org-2", contactName: "Jane", phoneE164: janePhone });
    });

    const result = await world.desk.receiveClientText(text("Synthetic new request"));

    expect(result).toMatchObject({ status: "held", conversation: { organizationId: "org-2" } });
    expect(world.store.heldConversations.map((held) => held.organizationId)).toEqual(["org-2"]);
    expect(world.sms.sent.map((message) => message.body)).toEqual([
      expect.stringMatching(/^\[held H\d+ Globex\] Synthetic new request/),
    ]);
  });

  it("makes the text an Unmatched text when the number was removed", async () => {
    const world = setup();
    afterLookup(world, () => world.store.removeContactPhone(janePhone));

    const result = await world.desk.receiveClientText(text("Synthetic new request"));

    expect(result.status).toBe("unmatched");
    expect(world.store.heldConversations).toEqual([]);
  });
});

describe("ticket desk: two texts arriving together", () => {
  it("joins the Ticket another text made active in between, instead of holding", async () => {
    const world = setup();
    const read = world.store.findLatestTicket.bind(world.store);
    let interleaved = false;
    let ticketId = "";
    world.store.findLatestTicket = async (organizationId) => {
      const latest = await read(organizationId);
      if (!interleaved) {
        interleaved = true;
        // Kyle's approval (or any join) made a Ticket active meanwhile.
        ticketId = world.store.seedTicket({
          organizationId,
          channel: "text",
          lastActivityAt: world.clock.now().toISOString(),
        }).id;
      }
      return latest;
    };

    const result = await world.desk.receiveClientText(text("Also the footer link is dead"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: ticketId } });
    expect(world.store.heldConversations).toEqual([]);
  });

  it("puts two texts from two numbers of one client in one conversation", async () => {
    const world = setup();
    const read = world.store.findLatestTicket.bind(world.store);
    let interleaved = false;
    world.store.findLatestTicket = async (organizationId) => {
      const latest = await read(organizationId);
      if (!interleaved) {
        interleaved = true;
        expect(
          await world.desk.receiveClientText(text("Joe: got it", { from: joePhone })),
        ).toMatchObject({ status: "held", isNew: true });
      }
      return latest;
    };

    const result = await world.desk.receiveClientText(text("Jane: got it too"));

    expect(result).toMatchObject({ status: "held", isNew: false });
    expect(world.store.heldConversations).toHaveLength(1);
    expect(world.store.heldTexts).toHaveLength(2);
  });
});

describe("ticket desk: Relay replies about held texts, before Kyle can answer or ignore them by text", () => {
  let replySid = 0;
  function kyleText(body: string) {
    replySid += 1;
    return { body, providerMessageId: `SMkyleheld${replySid}` };
  }

  async function heldWorld() {
    const world = setup();
    const held = await world.desk.receiveClientText(text("got the announcement, thanks"));
    if (held.status !== "held") throw new Error("expected a held text");
    world.sms.sent.length = 0;
    return { ...world, conversation: held.conversation };
  }

  // `#ok` approves (heldApproval.test.ts).
  for (const reply of ["#H{n} we're open till 5", "#H{n} IGNORE", "sounds good", "IGNORE"]) {
    it(`rejects "${reply}" with a clear reason and changes nothing`, async () => {
      const world = await heldWorld();
      const body = reply.replace("{n}", String(world.conversation.number));

      const result = await world.desk.receiveRelayReply(kyleText(body));

      expect(result).toEqual({ status: "rejected", reason: "held_not_supported" });
      expect(world.store.tickets.size).toBe(0);
      expect(world.store.heldConversations[0].state).toBe("held");
      // Nothing to the client; Kyle gets a notice, not an alert.
      expect(world.sms.sent).toEqual([{ to: testKylePhone, body: relayRejectionNotices.held_not_supported }]);
      expect(world.store.relayAlerts).toHaveLength(1);
      expect(world.store.relayReplies).toEqual([
        expect.objectContaining({ body, outcome: "rejected", reason: "held_not_supported" }),
      ]);
    });
  }

  it("rejects #new on a held-text alert: there's nothing to split", async () => {
    const world = await heldWorld();

    const result = await world.desk.receiveRelayReply(kyleText("#new split it"));

    expect(result).toEqual({ status: "rejected", reason: "nothing_to_split" });
    expect(world.store.tickets.size).toBe(0);
  });

  it("links a rejected reply to the held conversation its alert was about", async () => {
    const world = await heldWorld();

    await world.desk.receiveRelayReply(kyleText("sounds good"));

    expect(world.store.relayReplies[0]).toMatchObject({ heldConversationId: world.conversation.id });
  });

  it("logs a retried reply once and notices Kyle once", async () => {
    const world = await heldWorld();
    const reply = kyleText("sounds good");

    await world.desk.receiveRelayReply(reply);
    expect(await world.desk.receiveRelayReply(reply)).toEqual({ status: "duplicate" });

    expect(world.store.relayReplies).toHaveLength(1);
    expect(world.sms.sent).toHaveLength(1);
  });

  it("still routes a numbered reply to its Ticket", async () => {
    const world = await heldWorld();
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    await world.store.startRelayAlert({
      ticketId: ticket.id,
      messageId: null,
      body: `[#${ticket.number} Acme] older`,
      sentAt: "2026-12-02T10:00:00.000Z",
    });

    const result = await world.desk.receiveRelayReply(kyleText(`#${ticket.number} on it`));

    expect(result).toMatchObject({ status: "relayed", ticket: { id: ticket.id } });
  });
});
