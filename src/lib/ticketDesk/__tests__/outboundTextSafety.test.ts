import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTestDesk,
  testBusinessNumber,
  testKylePhone,
  testSiteUrl,
} from "@/lib/ticketDesk/testing";

/** Texts that went to clients (Kyle's own alerts left out). */
function clientTexts<T extends { to: string }>(sent: T[]) {
  return sent.filter((message) => message.to !== testKylePhone);
}

const janePhone = "+14785550101";
const bobPhone = "+14785550102";
const kyle = { id: "admin-1", email: "kyle@kygrsolutions.com" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan", memberEmails: ["jane@acme.example"] });
  world.store.addOrganization({ id: "org-2", name: "Globex", billingType: null });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Bob Roe", phoneE164: bobPhone });
  return world;
}

let sid = 0;
function text(body: string, from = janePhone) {
  sid += 1;
  return { from, to: testBusinessNumber, body, providerMessageId: `SMsafety${sid}`, mediaCount: 0 };
}

let request = 0;
function reply(body: string, overrides: { requestId?: string; organizationId?: string; expectedTo?: string | null } = {}) {
  request += 1;
  return {
    organizationId: overrides.organizationId ?? "org-1",
    author: kyle,
    body,
    requestId: overrides.requestId ?? `00000000-0000-4000-8000-${String(request).padStart(12, "0")}`,
    ...(overrides.expectedTo !== undefined ? { expectedTo: overrides.expectedTo } : {}),
  };
}

const retry = (conversationMessageId: string) => ({ organizationId: "org-1", conversationMessageId, author: kyle });

/** Admin moves Jane's number to Globex. */
function moveJaneToGlobex(world: ReturnType<typeof setup>) {
  world.store.removeContactPhone(janePhone);
  world.store.addContactPhone({ organizationId: "org-2", contactName: "Jane Doe", phoneE164: janePhone });
}

/** A quick reply to Jane that Twilio later reported undelivered. */
async function undeliveredReply(world: ReturnType<typeof setup>) {
  await world.desk.receiveClientText(text("is the site down?"));
  const sent = await world.desk.replyInConversation(reply("Your site is back up."));
  if (sent.status !== "sent") throw new Error(sent.status);
  const row = world.store.conversationMessages.find((entry) => entry.id === sent.conversationMessageId)!;
  await world.desk.recordTextDelivery({ providerMessageId: row.providerMessageId!, status: "undelivered", errorCode: "30003" });
  return row;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: a quick reply or Try again only goes to the client's number", () => {
  const changes = {
    "moved to another client": moveJaneToGlobex,
    removed: (world: ReturnType<typeof setup>) => world.store.removeContactPhone(janePhone),
    "set to texting off": (world: ReturnType<typeof setup>) => {
      world.store.contactPhones.find((entry) => entry.phoneE164 === janePhone)!.textingEnabled = false;
    },
  };
  const reasons = { "moved to another client": "no_number", removed: "no_number", "set to texting off": "texting_off" };

  for (const [label, change] of Object.entries(changes)) {
    it(`doesn't send a quick reply when the number is ${label} between the claim and the send`, async () => {
      const world = setup();
      await world.desk.receiveClientText(text("is the site down?"));
      const claim = world.store.startConversationReply.bind(world.store);
      world.store.startConversationReply = async (input) => {
        const claimed = await claim(input);
        change(world);
        return claimed;
      };

      const result = await world.desk.replyInConversation(reply("Looking now"));

      expect(result).toEqual({ status: "not_sent", reason: reasons[label as keyof typeof reasons] });
      expect(clientTexts(world.sms.sent)).toEqual([]);
      expect(world.store.conversationFor("org-1").map((entry) => entry.direction)).toEqual(["in"]);
      expect(world.store.conversationFor("org-1")[0].pendingState).toBe("pending");
    });
  }

  it("doesn't send a Try again when the number moved to another client between the claim and the send", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    const claim = world.store.startTextRetry.bind(world.store);
    world.store.startTextRetry = async (input) => {
      const claimed = await claim(input);
      moveJaneToGlobex(world);
      return claimed;
    };

    expect(await world.desk.retryText(retry(failed.id))).toEqual({ status: "not_sent", reason: "no_number" });
    expect(clientTexts(world.sms.sent)).toHaveLength(1);
    expect(world.store.conversationFor("org-1").filter((entry) => entry.retryOfId === failed.id)).toEqual([]);
  });

  it("holds Client setup off the number while the text is going out, and lets go after", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    const reservedDuringSend: boolean[] = [];
    world.sms.onSend = () => {
      reservedDuringSend.push(world.store.textReservedFor(janePhone));
    };

    expect(await world.desk.replyInConversation(reply("Looking now"))).toMatchObject({ status: "sent" });
    expect(reservedDuringSend).toEqual([true]);
    expect(world.store.textReservedFor(janePhone)).toBe(false);
  });
});

describe("ticket desk: a quick reply's record after the send", () => {
  it("reports a sent text as sent even when saving its MessageSid fails once", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const finish = world.store.finishConversationReply.bind(world.store);
    let calls = 0;
    world.store.finishConversationReply = async (input) => {
      calls += 1;
      if (calls === 1) throw new Error("connection lost");
      return finish(input);
    };

    const result = await world.desk.replyInConversation(reply("Looking now"));

    expect(result).toMatchObject({ status: "sent", to: janePhone });
    expect(world.store.conversationFor("org-1").at(-1)).toMatchObject({
      direction: "out",
      providerMessageId: expect.stringMatching(/^SM/),
    });
  });

  it("reports a sent text as sent even when its record keeps failing", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.store.finishConversationReply = async () => {
      throw new Error("connection lost");
    };

    expect(await world.desk.replyInConversation(reply("Looking now"))).toMatchObject({ status: "sent", to: janePhone });
    expect(clientTexts(world.sms.sent)).toHaveLength(1);
  });

  it("never shows a refused text whose record failed as sent: a resubmit reports its status unknown", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const finish = world.store.finishConversationReply.bind(world.store);
    world.store.finishConversationReply = async () => {
      throw new Error("connection lost");
    };
    world.sms.failing = true;
    const attempt = reply("Looking now");

    expect(await world.desk.replyInConversation(attempt)).toEqual({ status: "not_sent", reason: "failed" });
    const leftover = world.store.conversationFor("org-1").at(-1)!;
    expect(leftover).toMatchObject({ direction: "out", providerMessageId: null, deliveryStatus: null });
    expect(world.store.conversationFor("org-1")[0].pendingState).toBe("pending");

    world.store.finishConversationReply = finish;
    world.sms.failing = false;
    world.clock.set("2026-12-02T15:05:00.000Z");
    expect(await world.desk.replyInConversation(attempt)).toEqual({
      status: "unknown",
      conversationMessageId: leftover.id,
    });
    expect(clientTexts(world.sms.sent)).toEqual([]);
  });

  it("tells a double-submit that arrives mid-send that the text is still sending", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    const attempt = reply("Looking now");
    let second: unknown;
    world.sms.onSend = async () => {
      world.sms.onSend = null;
      second = await world.desk.replyInConversation(attempt);
    };

    const first = await world.desk.replyInConversation(attempt);

    expect(first).toMatchObject({ status: "sent" });
    expect(second).toEqual({ status: "in_flight", conversationMessageId: (first as { conversationMessageId: string }).conversationMessageId });
    expect(clientTexts(world.sms.sent)).toHaveLength(1);
  });

  it("refuses a requestId reused for a different text, or from another client", async () => {
    const world = setup();
    world.store.addContactPhone({ organizationId: "org-2", contactName: "Ops", phoneE164: "+14785550301" });
    await world.desk.receiveClientText(text("is the site down?"));
    await world.desk.receiveClientText(text("hello?", "+14785550301"));
    const requestId = "00000000-0000-4000-8000-00000000abcd";
    expect(await world.desk.replyInConversation(reply("Looking now", { requestId }))).toMatchObject({ status: "sent" });

    expect(await world.desk.replyInConversation(reply("Something else", { requestId }))).toEqual({ status: "conflict" });
    expect(
      await world.desk.replyInConversation(reply("Looking now", { requestId, organizationId: "org-2" })),
    ).toEqual({ status: "conflict" });
    expect(clientTexts(world.sms.sent)).toHaveLength(1);
  });

  it("returns a sent Try again as sent on a repeat, and one whose outcome is lost as unknown", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    world.sms.timingOut = true;
    expect(await world.desk.retryText(retry(failed.id))).toMatchObject({ status: "sent", uncertain: true });

    expect(await world.desk.retryText(retry(failed.id))).toMatchObject({ status: "unknown" });
  });
});

describe("ticket desk: a quick reply goes where the button said", () => {
  it("doesn't send when another contact texted after the page showed the number", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?", janePhone));
    await world.desk.receiveClientText(text("me too", bobPhone));

    expect(await world.desk.replyInConversation(reply("Looking now", { expectedTo: janePhone }))).toEqual({
      status: "number_changed",
      to: bobPhone,
    });
    expect(clientTexts(world.sms.sent)).toEqual([]);

    expect(await world.desk.replyInConversation(reply("Looking now", { expectedTo: bobPhone }))).toMatchObject({
      status: "sent",
      to: bobPhone,
    });
  });
});

describe("ticket desk: Try again answers what the original reply answered", () => {
  it("leaves a text that arrived after the original reply pending", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    world.clock.set("2026-12-02T15:01:00.000Z");
    await world.desk.receiveClientText(text("also, the form is broken"));

    expect(await world.desk.retryText(retry(failed.id))).toMatchObject({ status: "sent" });

    const inbound = world.store.conversationFor("org-1").filter((entry) => entry.direction === "in");
    expect(inbound.map((entry) => [entry.body, entry.pendingState])).toEqual([
      ["is the site down?", "answered"],
      ["also, the form is broken", "pending"],
    ]);
  });
});

describe("ticket desk: delivery callbacks", () => {
  it("keeps a status Twilio posts before the desk saved the MessageSid", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    const finish = world.store.finishConversationReply.bind(world.store);
    world.store.finishConversationReply = async (input) => {
      if (input.providerMessageId) {
        await world.desk.recordTextDelivery({ providerMessageId: input.providerMessageId, status: "delivered", errorCode: null });
      }
      return finish(input);
    };

    const result = await world.desk.replyInConversation(reply("Looking now"));

    expect(result).toMatchObject({ status: "sent" });
    expect(world.store.conversationFor("org-1").at(-1)).toMatchObject({ deliveryStatus: "delivered" });
  });

  it("keeps an early status on a texted Ticket reply too", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
      title: "The form is broken",
      description: "The form is broken",
    });
    const record = world.store.recordTicketReplyText.bind(world.store);
    world.store.recordTicketReplyText = async (input) => {
      if (input.providerMessageId) {
        await world.desk.recordTextDelivery({ providerMessageId: input.providerMessageId, status: "undelivered", errorCode: "30003" });
      }
      return record(input);
    };

    await world.desk.recordKyleReply({ ticketId: ticket.id, author: kyle, body: "On it.", channel: "portal", visibility: "public" });

    expect(world.store.conversationFor("org-1").at(-1)).toMatchObject({
      ticketId: ticket.id,
      deliveryStatus: "undelivered",
      deliveryErrorCode: "30003",
    });
  });

  it("treats Twilio's canceled as failed, so it can be tried again", async () => {
    const world = setup();
    await world.desk.receiveClientText(text("is the site down?"));
    const sent = await world.desk.replyInConversation(reply("Looking now"));
    if (sent.status !== "sent") throw new Error(sent.status);
    const row = world.store.conversationMessages.find((entry) => entry.id === sent.conversationMessageId)!;

    expect(await world.desk.recordTextDelivery({ providerMessageId: row.providerMessageId!, status: "canceled", errorCode: null })).toEqual({
      status: "applied",
    });
    expect(row.deliveryStatus).toBe("failed");
    expect(await world.desk.retryText(retry(row.id))).toMatchObject({ status: "sent" });
  });
});

describe("ticket desk: texts from a number assigned from Unmatched", () => {
  it("sends Kyle's replies from the Business number", async () => {
    const world = setup();
    const stranger = "+14785550999";
    const unknown = await world.desk.receiveClientText(text("this is Sam, new number", stranger));
    if (unknown.status !== "unmatched") throw new Error(unknown.status);
    await world.desk.assignUnmatchedText({
      unmatchedTextId: unknown.unmatchedText.id,
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      contactName: "Sam",
    });

    expect(await world.desk.replyInConversation(reply("Hi Sam"))).toMatchObject({ status: "sent", to: stranger });
    expect(world.store.conversationFor("org-1").at(-1)).toMatchObject({ direction: "out", fromNumber: testBusinessNumber });
  });
});

describe("ticket desk: a texted Ticket reply's record", () => {
  it("saves the texted reply in the conversation even when the first save fails", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
      title: "The form is broken",
      description: "The form is broken",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const record = world.store.recordTicketReplyText.bind(world.store);
    let calls = 0;
    world.store.recordTicketReplyText = async (input) => {
      calls += 1;
      if (calls === 1) throw new Error("connection lost");
      return record(input);
    };

    await world.desk.recordKyleReply({ ticketId: ticket.id, author: kyle, body: "On it.", channel: "portal", visibility: "public" });

    expect(world.store.conversationFor("org-1").at(-1)).toMatchObject({
      direction: "out",
      ticketId: ticket.id,
      providerMessageId: expect.stringMatching(/^SM/),
    });
    expect(world.mailer.sentOf("reply")).toEqual([]);
  });
});
