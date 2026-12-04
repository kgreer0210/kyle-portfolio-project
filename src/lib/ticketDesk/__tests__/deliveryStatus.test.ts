import { describe, expect, it } from "vitest";
import {
  createTestDesk,
  testKylePhone,
  testSiteUrl,
} from "@/lib/ticketDesk/testing";

/** Texts that went to clients (Kyle's own alerts left out). */
function clientTexts<T extends { to: string }>(sent: T[]) {
  return sent.filter((message) => message.to !== testKylePhone);
}

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: "kyle@kygrsolutions.com" };
const statusCallbackUrl = `${testSiteUrl}/api/twilio/status`;

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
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
  return {
    from,
    to: "+14787775799",
    body,
    providerMessageId: `SMin${sid}`,
    mediaCount: 0,
  };
}

let request = 0;
function reply(body: string) {
  request += 1;
  return {
    organizationId: "org-1",
    author: kyle,
    body,
    requestId: `00000000-0000-4000-8000-${String(request).padStart(12, "0")}`,
  };
}

/** A client texted and Kyle answered with a quick reply; returns the reply's row. */
async function quickReplySent(
  world: ReturnType<typeof setup>,
  body = "On it.",
) {
  await world.desk.receiveClientText(text("is the site down?"));
  const result = await world.desk.replyInConversation(reply(body));
  if (result.status !== "sent")
    throw new Error(`expected sent, got ${result.status}`);
  const row = world.store.conversationMessages.find(
    (entry) => entry.id === result.conversationMessageId,
  )!;
  return row;
}

function callback(
  providerMessageId: string,
  status: string,
  errorCode: string | null = null,
) {
  return { providerMessageId, status, errorCode };
}

describe("ticket desk: outbound text delivery status", () => {
  it("asks Twilio for status callbacks on a quick reply", async () => {
    const world = setup();
    await quickReplySent(world);

    expect(clientTexts(world.sms.sent)).toEqual([
      { to: janePhone, body: "On it.", statusCallbackUrl },
    ]);
  });

  it("applies statuses forward only, whatever order the callbacks arrive in", async () => {
    const world = setup();
    const row = await quickReplySent(world);
    const sidOut = row.providerMessageId!;

    expect(
      await world.desk.recordTextDelivery(callback(sidOut, "sent")),
    ).toEqual({ status: "applied" });
    expect(row.deliveryStatus).toBe("sent");

    world.clock.set("2026-12-02T15:00:05.000Z");
    expect(
      await world.desk.recordTextDelivery(callback(sidOut, "delivered")),
    ).toEqual({ status: "applied" });
    // Late, out-of-order callbacks never move it back.
    for (const late of ["sending", "queued", "sent", "failed", "undelivered"]) {
      expect(
        await world.desk.recordTextDelivery(callback(sidOut, late, "30003")),
      ).toEqual({ status: "stale" });
    }
    expect(row).toMatchObject({
      deliveryStatus: "delivered",
      deliveryStatusAt: "2026-12-02T15:00:05.000Z",
      deliveryErrorCode: null,
    });
  });

  it("keeps a failure over earlier statuses, but a later delivered wins", async () => {
    const world = setup();
    const row = await quickReplySent(world);
    const sidOut = row.providerMessageId!;

    await world.desk.recordTextDelivery(
      callback(sidOut, "undelivered", "30003"),
    );
    expect(row).toMatchObject({
      deliveryStatus: "undelivered",
      deliveryErrorCode: "30003",
    });

    expect(
      await world.desk.recordTextDelivery(callback(sidOut, "sent")),
    ).toEqual({ status: "stale" });
    expect(
      await world.desk.recordTextDelivery(callback(sidOut, "failed", "30008")),
    ).toEqual({ status: "stale" });
    expect(row).toMatchObject({
      deliveryStatus: "undelivered",
      deliveryErrorCode: "30003",
    });

    expect(
      await world.desk.recordTextDelivery(callback(sidOut, "delivered")),
    ).toEqual({ status: "applied" });
    expect(row).toMatchObject({
      deliveryStatus: "delivered",
      deliveryErrorCode: null,
    });
  });

  it("changes no text for an unknown MessageSid (kept until a text gets it) or status", async () => {
    const world = setup();
    const row = await quickReplySent(world);
    const before = structuredClone(world.store.conversationMessages);

    expect(
      await world.desk.recordTextDelivery(callback("SMnobody", "delivered")),
    ).toEqual({ status: "staged" });
    // An inbound text's SID is not an outbound text.
    const inbound = world.store
      .conversationFor("org-1")
      .find((entry) => entry.direction === "in")!;
    expect(
      await world.desk.recordTextDelivery(
        callback(inbound.providerMessageId!, "delivered"),
      ),
    ).toEqual({
      status: "staged",
    });
    expect(
      await world.desk.recordTextDelivery(
        callback(row.providerMessageId!, "receiving"),
      ),
    ).toEqual({
      status: "ignored",
    });
    expect(world.store.conversationMessages).toEqual(before);
  });
});

describe("ticket desk: the daily sweep of statuses no text got", () => {
  /** Stage a delivered callback for the SID the next send will get, then reply after `days`. */
  async function replyAfterStagedStatus(days: number) {
    const world = setup();
    world.clock.set("2026-12-01T12:00:00.000Z");
    await world.desk.receiveClientText(text("is the site down?"));
    const nextSid = `SM${world.sms.sent.length + 1}`;
    await world.desk.recordTextDelivery(callback(nextSid, "delivered"));
    world.clock.set(new Date(Date.parse("2026-12-01T12:00:00.000Z") + days * 86_400_000).toISOString());
    const swept = await world.desk.sweepStagedTextDeliveries();
    const result = await world.desk.replyInConversation(reply("On it."));
    if (result.status !== "sent") throw new Error(`expected sent, got ${result.status}`);
    const row = world.store.conversationMessages.find((entry) => entry.id === result.conversationMessageId)!;
    return { swept, row };
  }

  it("removes a status staged more than 7 days ago, so no later text can pick it up", async () => {
    const { swept, row } = await replyAfterStagedStatus(8);
    expect(swept).toEqual({ removed: 1 });
    expect(row.deliveryStatus).toBe("queued");
  });

  it("keeps a status staged within the last 7 days", async () => {
    const { swept, row } = await replyAfterStagedStatus(6);
    expect(swept).toEqual({ removed: 0 });
    expect(row.deliveryStatus).toBe("delivered");
  });
});

describe("ticket desk: Ticket replies in the client's conversation", () => {
  async function kyleReplies(
    world: ReturnType<typeof setup>,
    ticketId: string,
    body: string,
  ) {
    const result = await world.desk.recordKyleReply({
      ticketId,
      author: kyle,
      body,
      channel: "portal",
      visibility: "public",
    });
    if (result.status !== "posted")
      throw new Error(`expected posted, got ${result.status}`);
    return result.messageId;
  }

  it("records a texted reply as an outbound conversation text with its MessageSid and the Ticket", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
    });

    const messageId = await kyleReplies(
      world,
      ticket.id,
      "Fixed it. Try the form again.",
    );

    expect(clientTexts(world.sms.sent)).toEqual([
      {
        to: janePhone,
        body: "Fixed it. Try the form again.",
        statusCallbackUrl,
      },
    ]);
    const outbound = world.store
      .conversationFor("org-1")
      .filter((entry) => entry.direction === "out");
    expect(outbound).toEqual([
      expect.objectContaining({
        body: "Fixed it. Try the form again.",
        toNumber: janePhone,
        providerMessageId: expect.stringMatching(/^SM/),
        deliveryStatus: "queued",
        ticketId: ticket.id,
        ticketMessageId: messageId,
        authorId: kyle.id,
        pendingState: null,
      }),
    ]);
    expect(world.mailer.sent).toEqual([]);

    await world.desk.recordTextDelivery(
      callback(outbound[0].providerMessageId!, "delivered"),
    );
    expect(world.store.conversationFor("org-1").at(-1)?.deliveryStatus).toBe(
      "delivered",
    );
  });

  it("records a reply that fell back to email as sent by email instead", async () => {
    const world = setup();
    world.store.organizations.get("org-1")!.memberEmails = ["jane@acme.test"];
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
    });
    await world.store.recordTextKeywordConsent({
      phoneE164: janePhone,
      consent: false,
      keyword: "STOP",
      occurredAt: world.clock.now().toISOString(),
    });

    const messageId = await kyleReplies(world, ticket.id, "Fixed it.");

    expect(clientTexts(world.sms.sent)).toEqual([]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
    const outbound = world.store
      .conversationFor("org-1")
      .filter((entry) => entry.direction === "out");
    expect(outbound).toEqual([
      expect.objectContaining({
        body: "Fixed it.",
        providerMessageId: null,
        deliveryStatus: "email_fallback",
        ticketId: ticket.id,
        ticketMessageId: messageId,
        authorId: kyle.id,
      }),
    ]);
  });

  it("records a Twilio refusal's fallback the same way", async () => {
    const world = setup();
    world.store.organizations.get("org-1")!.memberEmails = ["jane@acme.test"];
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
    });
    world.sms.failing = true;

    await kyleReplies(world, ticket.id, "Fixed it.");

    expect(world.mailer.sentOf("reply")).toHaveLength(1);
    expect(
      world.store
        .conversationFor("org-1")
        .filter((entry) => entry.direction === "out"),
    ).toEqual([
      expect.objectContaining({
        deliveryStatus: "email_fallback",
        providerMessageId: null,
      }),
    ]);
  });

  it("records nothing in the conversation for an internal note or a portal Ticket's reply", async () => {
    const world = setup();
    world.store.organizations.get("org-1")!.memberEmails = ["jane@acme.test"];
    const textTicket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
    });
    const portalTicket = world.store.seedTicket({
      organizationId: "org-1",
      channel: "portal",
    });

    await world.desk.recordKyleReply({
      ticketId: textTicket.id,
      author: kyle,
      body: "Note to self",
      channel: "portal",
      visibility: "internal",
    });
    await kyleReplies(world, portalTicket.id, "Fixed it.");

    expect(
      world.store
        .conversationFor("org-1")
        .filter((entry) => entry.direction === "out"),
    ).toEqual([]);
  });
});

describe("ticket desk: Try again on a text that wasn't delivered", () => {
  async function undeliveredReply(world: ReturnType<typeof setup>) {
    const row = await quickReplySent(world, "Your site is back up.");
    await world.desk.recordTextDelivery(
      callback(row.providerMessageId!, "undelivered", "30003"),
    );
    return row;
  }

  const retry = (conversationMessageId: string) => ({
    organizationId: "org-1",
    conversationMessageId,
    author: kyle,
  });

  it("sends it again as a new outbound text, leaving the failed one as it was", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    world.clock.set("2026-12-02T16:00:00.000Z");

    const result = await world.desk.retryText(retry(failed.id));

    expect(result).toMatchObject({ status: "sent" });
    expect(clientTexts(world.sms.sent)).toEqual([
      { to: janePhone, body: "Your site is back up.", statusCallbackUrl },
      { to: janePhone, body: "Your site is back up.", statusCallbackUrl },
    ]);
    const outbound = world.store
      .conversationFor("org-1")
      .filter((entry) => entry.direction === "out");
    expect(outbound).toEqual([
      expect.objectContaining({
        id: failed.id,
        deliveryStatus: "undelivered",
        retryOfId: null,
      }),
      expect.objectContaining({
        body: "Your site is back up.",
        toNumber: janePhone,
        providerMessageId: expect.stringMatching(/^SM/),
        deliveryStatus: "queued",
        retryOfId: failed.id,
        authorId: kyle.id,
        createdAt: "2026-12-02T16:00:00.000Z",
      }),
    ]);
    expect(outbound[1].providerMessageId).not.toBe(failed.providerMessageId);
  });

  it("sends once when Try again is pressed twice", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);

    const [first, second] = await Promise.all([
      world.desk.retryText(retry(failed.id)),
      world.desk.retryText(retry(failed.id)),
    ]);
    const third = await world.desk.retryText(retry(failed.id));

    // The second arrives while the first is sending; the third after it went out.
    expect([first.status, second.status].sort()).toEqual(["in_flight", "sent"]);
    expect(third.status).toBe("duplicate");
    expect(clientTexts(world.sms.sent)).toHaveLength(2);
    expect(
      world.store
        .conversationFor("org-1")
        .filter((entry) => entry.retryOfId === failed.id),
    ).toHaveLength(1);
  });

  it("returns the first retry on a repeat even after a late callback says the original arrived", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    const first = await world.desk.retryText(retry(failed.id));
    expect(first).toMatchObject({ status: "sent" });
    await world.desk.recordTextDelivery(callback(failed.providerMessageId!, "delivered", null));

    expect(await world.desk.retryText(retry(failed.id))).toMatchObject({ status: "duplicate" });
    expect(clientTexts(world.sms.sent)).toHaveLength(2);
  });

  it("doesn't send the retry when the original's late delivered callback lands before the re-check", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    world.store.beforeConversationTextCheck = async () => {
      world.store.beforeConversationTextCheck = null;
      await world.desk.recordTextDelivery(callback(failed.providerMessageId!, "delivered", null));
    };

    expect(await world.desk.retryText(retry(failed.id))).toEqual({ status: "not_retryable" });

    expect(clientTexts(world.sms.sent)).toHaveLength(1);
    // The retry's claim is withdrawn: a repeat finds nothing to try again.
    expect(world.store.conversationFor("org-1").filter((entry) => entry.retryOfId)).toEqual([]);
    expect(await world.desk.retryText(retry(failed.id))).toEqual({ status: "not_retryable" });
  });

  it("won't retry a text that hasn't failed, or another client's text", async () => {
    const world = setup();
    world.store.addOrganization({ id: "org-2", name: "Other" });
    const row = await quickReplySent(world);

    expect(await world.desk.retryText(retry(row.id))).toEqual({
      status: "not_retryable",
    });
    expect(
      await world.desk.retryText({ ...retry(row.id), organizationId: "org-2" }),
    ).toEqual({
      status: "not_found",
    });
    expect(clientTexts(world.sms.sent)).toHaveLength(1);
  });

  it("doesn't text a number that opted out since, and writes nothing", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    await world.store.recordTextKeywordConsent({
      phoneE164: janePhone,
      consent: false,
      keyword: "STOP",
      occurredAt: world.clock.now().toISOString(),
    });

    expect(await world.desk.retryText(retry(failed.id))).toEqual({
      status: "not_sent",
      reason: "opted_out",
    });
    expect(clientTexts(world.sms.sent)).toHaveLength(1);
    expect(
      world.store.conversationFor("org-1").filter((entry) => entry.retryOfId),
    ).toEqual([]);
    expect(world.mailer.sent).toEqual([]);
  });

  it("can be tried again after Twilio refuses the retry", async () => {
    const world = setup();
    const failed = await undeliveredReply(world);
    world.sms.failing = true;

    expect(await world.desk.retryText(retry(failed.id))).toEqual({
      status: "not_sent",
      reason: "failed",
    });
    expect(
      world.store.conversationFor("org-1").filter((entry) => entry.retryOfId),
    ).toEqual([]);

    world.sms.failing = false;
    expect(await world.desk.retryText(retry(failed.id))).toMatchObject({
      status: "sent",
    });
  });

  it("keeps a retried Ticket reply on its Ticket", async () => {
    const world = setup();
    const ticket = world.store.seedTextTicket({
      organizationId: "org-1",
      fromNumber: janePhone,
    });
    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "Fixed it.",
      channel: "portal",
      visibility: "public",
    });
    const sent = world.store
      .conversationFor("org-1")
      .find((entry) => entry.direction === "out")!;
    await world.desk.recordTextDelivery(
      callback(sent.providerMessageId!, "failed", "30008"),
    );

    expect(await world.desk.retryText(retry(sent.id))).toMatchObject({
      status: "sent",
    });

    expect(world.store.conversationFor("org-1").at(-1)).toMatchObject({
      retryOfId: sent.id,
      ticketId: ticket.id,
      ticketMessageId: null,
      deliveryStatus: "queued",
    });
  });
});

describe("ticket desk: a quick reply has no email fallback", () => {
  it("is not sent, and nothing is emailed, when Twilio refuses it", async () => {
    const world = setup();
    world.store.organizations.get("org-1")!.memberEmails = ["jane@acme.test"];
    await world.desk.receiveClientText(text("thanks!"));
    world.sms.failing = true;

    expect(
      await world.desk.replyInConversation(reply("You're welcome")),
    ).toEqual({
      status: "not_sent",
      reason: "failed",
    });
    expect(world.mailer.sent).toEqual([]);
    expect(
      world.store
        .conversationFor("org-1")
        .filter((entry) => entry.direction === "out"),
    ).toEqual([]);
  });
});
