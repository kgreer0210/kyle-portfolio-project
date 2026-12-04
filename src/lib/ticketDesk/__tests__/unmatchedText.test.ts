import { describe, expect, it } from "vitest";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

const strangerPhone = "+14785550999";
const janePhone = "+14785550101";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.com"] });
  world.store.addOrganization({ id: "org-2", name: "Globex", memberEmails: [] });
  world.store.addContactPhone({ organizationId: "org-2", contactName: "Hank", phoneE164: janePhone });
  return world;
}

let sid = 0;
function text(body: string, from = strangerPhone) {
  sid += 1;
  return { from, body, providerMessageId: `SMin${sid}`, mediaCount: 0 };
}

function kyleText(body: string) {
  sid += 1;
  return { body, providerMessageId: `SMkyle${sid}` };
}

function alertsToKyle(sms: { sent: Array<{ to: string; body: string }> }) {
  return sms.sent.filter((message) => message.to === testKylePhone).map((message) => message.body);
}

async function receiveUnmatched(world: ReturnType<typeof setup>, body: string, from = strangerPhone) {
  const result = await world.desk.receiveClientText(text(body, from));
  if (result.status !== "unmatched") throw new Error(`expected an Unmatched text, got ${result.status}`);
  return result.unmatchedText;
}

describe("ticket desk: Unmatched texts", () => {
  it("records a text from an unknown number as a pending Unmatched text, not a Ticket", async () => {
    const world = setup();

    const unmatched = await receiveUnmatched(world, "Hi, is this Kyle? Need a website");

    expect(world.store.tickets.size).toBe(0);
    expect(world.store.unmatchedTexts).toEqual([
      expect.objectContaining({
        id: unmatched.id,
        fromNumber: strangerPhone,
        body: "Hi, is this Kyle? Need a website",
        receivedAt: world.clock.now().toISOString(),
        outcome: "pending",
        organizationId: null,
        ticketId: null,
      }),
    ]);
    // Nothing goes back to the stranger.
    expect(world.sms.sent.filter((message) => message.to === strangerPhone)).toEqual([]);
  });

  it("sends Kyle an [unknown] Relay alert for each new Unmatched text and logs it", async () => {
    const world = setup();

    const first = await receiveUnmatched(world, "Hi, is this Kyle?");
    const second = await receiveUnmatched(world, "Need a quote");

    expect(alertsToKyle(world.sms)).toEqual([
      `[unknown] ${strangerPhone}: Hi, is this Kyle?\nReply IGNORE to dismiss, or assign it in the admin.`,
      `[unknown] ${strangerPhone}: Need a quote\nReply IGNORE to dismiss, or assign it in the admin.`,
    ]);
    expect(world.store.relayAlerts).toEqual([
      expect.objectContaining({ ticketId: null, unmatchedTextId: first.id }),
      expect.objectContaining({ ticketId: null, unmatchedTextId: second.id }),
    ]);
  });

  it("ignores a retried webhook for an Unmatched text", async () => {
    const world = setup();
    const input = text("Hi there");

    await world.desk.receiveClientText(input);
    const retry = await world.desk.receiveClientText(input);

    expect(retry).toEqual({ status: "duplicate" });
    expect(world.store.unmatchedTexts).toHaveLength(1);
    expect(alertsToKyle(world.sms)).toHaveLength(1);
  });

  it("assigning one saves the number to the client and opens a Text Ticket from it", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Hi it's Bob from Acme, the site is down");
    world.clock.set("2026-12-02T16:00:00.000Z");

    const result = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    if (result.status !== "assigned") throw new Error(`expected assigned, got ${result.status}`);
    await result.followUp();

    expect(world.store.contactPhones).toContainEqual({
      organizationId: "org-1",
      contactName: "Bob",
      phoneE164: strangerPhone,
    });
    expect(world.store.tickets.get(result.ticket.id)).toMatchObject({
      organizationId: "org-1",
      channel: "text",
      status: "open",
      createdBy: null,
      title: "Hi it's Bob from Acme, the site is down",
      description: "Hi it's Bob from Acme, the site is down",
      priority: "high",
    });
    expect(world.store.unmatchedTexts[0]).toMatchObject({
      outcome: "assigned",
      organizationId: "org-1",
      ticketId: result.ticket.id,
      resolvedAt: "2026-12-02T16:00:00.000Z",
    });
    // Triaged and given a Notion task like any new Ticket; the new contact is welcomed.
    expect(world.notion.taskFor(result.ticket.id)).not.toBeNull();
    expect(world.sms.sent.filter((message) => message.to === strangerPhone)).toHaveLength(1);
  });

  it("matches the next text from an assigned number automatically", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Site is down");
    const assigned = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    if (assigned.status !== "assigned") throw new Error("expected assigned");

    const next = await world.desk.receiveClientText(text("Still down"));

    expect(next).toMatchObject({ status: "joined", ticket: { id: assigned.ticket.id } });
    expect(world.store.unmatchedTexts).toHaveLength(1);
  });

  it("sends Kyle's replies on the assigned Ticket back to that number by text", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Site is down");
    const assigned = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    if (assigned.status !== "assigned") throw new Error("expected assigned");

    // Kyle answers the [unknown] alert: it now reaches the assigned Ticket.
    const reply = await world.desk.receiveRelayReply(kyleText("On it, Bob"));

    expect(reply).toMatchObject({ status: "relayed", ticket: { id: assigned.ticket.id } });
    expect(world.sms.sent).toContainEqual({ to: strangerPhone, body: "On it, Bob" });
  });

  it("routes a text that arrives while Kyle assigns the number as a client text", async () => {
    const world = setup();
    const earlier = await receiveUnmatched(world, "Site is down");
    // The second text's lookup reads "not saved", then the assignment
    // commits (saving the number and moving the pending texts) before the
    // desk records it.
    const lookup = world.store.findContactByPhone.bind(world.store);
    let assignedTicketId: string | null = null;
    world.store.findContactByPhone = async (phone) => {
      const found = await lookup(phone);
      if (!assignedTicketId && phone === strangerPhone) {
        const assigned = await world.desk.assignUnmatchedText({
          unmatchedTextId: earlier.id,
          organization: acme,
          contactName: "Bob",
        });
        if (assigned.status !== "assigned") throw new Error("expected assigned");
        assignedTicketId = assigned.ticket.id;
      }
      return found;
    };

    const result = await world.desk.receiveClientText(text("Still down"));

    expect(result).toMatchObject({ status: "joined", ticket: { id: assignedTicketId } });
    // Nothing is left in the queue, and Kyle gets no "[unknown]" alert for it.
    expect(world.store.unmatchedTexts).toHaveLength(1);
    expect(world.store.unmatchedTexts[0].outcome).toBe("assigned");
    expect(alertsToKyle(world.sms).filter((body) => body.startsWith("[unknown]"))).toHaveLength(1);
    expect(world.store.messagesFor(assignedTicketId!).map((message) => message.body)).toContain(
      "Still down",
    );
    expect(world.store.inboundTexts.find((entry) => entry.ticketId === assignedTicketId && entry.messageId))
      .toBeDefined();
  });

  it("records nothing as Unmatched when the number is saved before the record, and a retry is a duplicate", async () => {
    const world = setup();
    const lookup = world.store.findContactByPhone.bind(world.store);
    let saved = false;
    world.store.findContactByPhone = async (phone) => {
      const found = await lookup(phone);
      if (!saved && phone === strangerPhone) {
        saved = true;
        world.store.addContactPhone({ organizationId: "org-1", contactName: "Bob", phoneE164: strangerPhone });
      }
      return found;
    };
    const input = text("Hi it's Bob, new number");

    const result = await world.desk.receiveClientText(input);
    const retry = await world.desk.receiveClientText(input);

    // Routed as the client's text instead: held for Kyle (ADR-0003).
    expect(result).toMatchObject({ status: "held", conversation: { organizationId: "org-1" } });
    expect(retry).toEqual({ status: "duplicate" });
    expect(world.store.unmatchedTexts).toEqual([]);
    expect(world.store.heldTexts).toHaveLength(1);
  });

  it("folds the number's other pending texts into the same Ticket", async () => {
    const world = setup();
    const first = await receiveUnmatched(world, "Hi it's Bob");
    world.clock.set("2026-12-02T15:05:00.000Z");
    const second = await receiveUnmatched(world, "the contact form is broken");
    const other = await receiveUnmatched(world, "spam", "+14785550888");

    const assigned = await world.desk.assignUnmatchedText({
      unmatchedTextId: second.id,
      organization: acme,
      contactName: "Bob",
    });
    if (assigned.status !== "assigned") throw new Error("expected assigned");

    expect(world.store.tickets.size).toBe(1);
    expect(assigned.ticket.description).toBe("Hi it's Bob");
    expect(world.store.messagesFor(assigned.ticket.id).map((message) => message.body)).toEqual([
      "the contact form is broken",
    ]);
    const outcomes = Object.fromEntries(
      world.store.unmatchedTexts.map((entry) => [entry.id, entry.outcome]),
    );
    expect(outcomes).toEqual({ [first.id]: "assigned", [second.id]: "assigned", [other.id]: "pending" });
  });

  it("won't assign a number already saved to another client", async () => {
    const world = setup();
    // Saved to Globex after the text arrived.
    const unmatched = await receiveUnmatched(world, "hello");
    world.store.addContactPhone({ organizationId: "org-2", contactName: "Bob", phoneE164: strangerPhone });

    const result = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });

    expect(result).toEqual({ status: "number_taken" });
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.unmatchedTexts[0].outcome).toBe("pending");
  });

  it("leaves nothing behind when the assignment fails, so Kyle can try again", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "hello");
    const assign = world.store.assignUnmatchedTexts;
    world.store.assignUnmatchedTexts = async () => {
      throw new Error("database went away");
    };

    await expect(
      world.desk.assignUnmatchedText({ unmatchedTextId: unmatched.id, organization: acme, contactName: "Bob" }),
    ).rejects.toThrow();
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.contactPhones.some((p) => p.phoneE164 === strangerPhone)).toBe(false);
    expect(world.store.unmatchedTexts[0].outcome).toBe("pending");

    world.store.assignUnmatchedTexts = assign;
    const retry = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    expect(retry.status).toBe("assigned");
    expect(world.store.tickets.size).toBe(1);
  });

  it("sends the welcome text only after the assignment commits, and never on a repeat", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "hello");

    const result = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    if (result.status !== "assigned") throw new Error(result.status);
    // Nothing is texted before the follow-up runs.
    expect(world.sms.sent.filter((m) => m.to === strangerPhone)).toEqual([]);
    await result.followUp();
    expect(world.sms.sent.filter((m) => m.to === strangerPhone)).toHaveLength(1);

    const again = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    expect(again).toEqual({ status: "already_resolved", outcome: "assigned" });
    expect(world.store.tickets.size).toBe(1);
  });

  it("can't assign or ignore one twice", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "hello");
    await world.desk.ignoreUnmatchedText(unmatched.id);

    expect(
      await world.desk.assignUnmatchedText({
        unmatchedTextId: unmatched.id,
        organization: acme,
        contactName: "Bob",
      }),
    ).toEqual({ status: "already_resolved", outcome: "ignored" });
    expect(await world.desk.ignoreUnmatchedText(unmatched.id)).toEqual({
      status: "already_resolved",
      outcome: "ignored",
    });
    expect(await world.desk.ignoreUnmatchedText("missing")).toEqual({ status: "not_found" });
    expect(world.store.tickets.size).toBe(0);
  });

  it("ignoring one from the admin has no other side effects", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Buy cheap followers");
    const textsBefore = world.sms.sent.length;
    world.clock.set("2026-12-02T16:00:00.000Z");

    expect(await world.desk.ignoreUnmatchedText(unmatched.id)).toEqual({ status: "ignored" });

    expect(world.store.unmatchedTexts[0]).toMatchObject({
      outcome: "ignored",
      resolvedAt: "2026-12-02T16:00:00.000Z",
      organizationId: null,
      ticketId: null,
    });
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.contactPhones.map((phone) => phone.phoneE164)).not.toContain(strangerPhone);
    expect(world.sms.sent).toHaveLength(textsBefore);
    expect(world.mailer.sent).toEqual([]);
    expect(world.notion.tasks.size).toBe(0);
  });

  it("Kyle can ignore one by replying IGNORE to its alert", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Buy cheap followers");
    const textsBefore = world.sms.sent.length;

    const reply = await world.desk.receiveRelayReply(kyleText(" Ignore "));

    expect(reply).toEqual({ status: "ignored", unmatchedTextId: unmatched.id });
    expect(world.store.unmatchedTexts[0].outcome).toBe("ignored");
    expect(world.store.relayReplies.at(-1)).toMatchObject({
      outcome: "ignored",
      unmatchedTextId: unmatched.id,
      ticketId: null,
    });
    expect(world.store.tickets.size).toBe(0);
    expect(world.sms.sent).toHaveLength(textsBefore);
  });

  it("logs IGNORE once when it is interrupted after the dismissal and the webhook replayed", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Buy cheap followers");
    const reply = kyleText("IGNORE");

    // The dismissal and the log row are one transaction: both roll back.
    world.store.interruptNextIntake = true;
    await expect(world.desk.receiveRelayReply(reply)).rejects.toThrow();
    expect(world.store.relayReplies).toEqual([]);
    expect(world.store.unmatchedTexts[0].outcome).toBe("pending");

    const retry = await world.desk.receiveRelayReply(reply);
    const again = await world.desk.receiveRelayReply(reply);

    expect(retry).toEqual({ status: "ignored", unmatchedTextId: unmatched.id });
    expect(again).toEqual({ status: "duplicate" });
    expect(world.store.unmatchedTexts[0].outcome).toBe("ignored");
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "ignored", unmatchedTextId: unmatched.id }),
    ]);
  });

  it("a replayed IGNORE dismisses nothing after a newer [unknown] alert arrived", async () => {
    const world = setup();
    const first = await receiveUnmatched(world, "Buy cheap followers");
    const reply = kyleText("IGNORE");
    expect(await world.desk.receiveRelayReply(reply)).toEqual({
      status: "ignored",
      unmatchedTextId: first.id,
    });

    // A new stranger texts, so the latest alert is now about them.
    const second = await receiveUnmatched(world, "Is this Kyle?", "+14785550998");
    const textsBefore = world.sms.sent.length;

    // Twilio retries Kyle's IGNORE: it is routed to the newer alert, but
    // its MessageSid is checked before anything is dismissed.
    const replay = await world.desk.receiveRelayReply(reply);

    expect(replay).toEqual({ status: "duplicate" });
    expect(world.store.unmatchedTexts.find((entry) => entry.id === second.id)?.outcome).toBe("pending");
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "ignored", unmatchedTextId: first.id }),
    ]);
    expect(world.sms.sent).toHaveLength(textsBefore);
  });

  it("rejects IGNORE once for a text Kyle already assigned, and changes nothing", async () => {
    const world = setup();
    const unmatched = await receiveUnmatched(world, "Need a quote");
    const assigned = await world.desk.assignUnmatchedText({
      unmatchedTextId: unmatched.id,
      organization: acme,
      contactName: "Bob",
    });
    if (assigned.status !== "assigned") throw new Error(assigned.status);
    const reply = kyleText("IGNORE");

    const first = await world.desk.receiveRelayReply(reply);
    const replay = await world.desk.receiveRelayReply(reply);

    expect(first).toEqual({ status: "rejected", reason: "already_assigned" });
    expect(replay).toEqual({ status: "duplicate" });
    expect(world.store.unmatchedTexts[0].outcome).toBe("assigned");
    expect(world.store.relayReplies).toEqual([
      expect.objectContaining({ outcome: "rejected", reason: "already_assigned", unmatchedTextId: unmatched.id }),
    ]);
    expect(alertsToKyle(world.sms).filter((body) => body.startsWith("Not ignored"))).toHaveLength(1);
  });

  it("rejects any other reply to an [unknown] alert, so nothing reaches the stranger", async () => {
    const world = setup();
    await receiveUnmatched(world, "Is this Kyle?");

    const reply = await world.desk.receiveRelayReply(kyleText("Yes, who's this?"));

    expect(reply).toEqual({ status: "rejected", reason: "unmatched_text" });
    expect(world.store.unmatchedTexts[0].outcome).toBe("pending");
    expect(world.sms.sent.filter((message) => message.to === strangerPhone)).toEqual([]);
    expect(alertsToKyle(world.sms).at(-1)).toMatch(/^Not sent: that alert was a text from an unknown number/);
  });

  it("still records the Unmatched text when the alert can't be sent", async () => {
    const world = setup();
    world.sms.failing = true;

    await receiveUnmatched(world, "hello");

    expect(world.store.unmatchedTexts).toHaveLength(1);
  });
});
