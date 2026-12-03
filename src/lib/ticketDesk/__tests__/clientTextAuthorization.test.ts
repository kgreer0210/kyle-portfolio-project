import { afterEach, describe, expect, it, vi } from "vitest";
import { doneText } from "@/lib/ticketDesk/desk";
import { createTestDesk, testAdminEmail } from "@/lib/ticketDesk/testing";

const kyle = { id: "admin-1", email: testAdminEmail };
const janePhone = "+14785550101";

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", memberEmails: ["jane@acme.example"] });
  world.store.addOrganization({ id: "org-2", name: "Globex", memberEmails: ["ops@globex.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: janePhone });
  // Who owned the number at the moment each text went out.
  const send = world.sms.send.bind(world.sms);
  const ownerAtSend: Array<string | null> = [];
  world.sms.send = async (message) => {
    ownerAtSend.push(
      world.store.contactPhones.find((entry) => entry.phoneE164 === message.to)?.organizationId ?? null,
    );
    return send(message);
  };
  return { ...world, ownerAtSend };
}

async function textTicket(world: ReturnType<typeof setup>) {
  const opened = await world.desk.receiveClientText({
    from: janePhone,
    body: "The form is broken",
    providerMessageId: "SMopen",
    mediaCount: 0,
  });
  if (opened.status !== "opened") throw new Error(opened.status);
  await opened.followUp();
  world.sms.sent.length = 0;
  world.ownerAtSend.length = 0;
  return opened.ticket;
}

/**
 * An admin moves Jane's number to Globex (with texting on) the moment any
 * lookup outside the authorization returns: right after an ownership check,
 * before the opt-out and texting checks and the send.
 */
function moveNumberAfterAnyLookup(world: ReturnType<typeof setup>) {
  const move = () => {
    const phone = world.store.contactPhones.find((entry) => entry.phoneE164 === janePhone);
    if (phone) phone.organizationId = "org-2";
  };
  for (const method of ["findContactByPhone", "isTextOptedOut", "isTextingDisabled"] as const) {
    const original = world.store[method].bind(world.store) as (phone: string) => Promise<unknown>;
    (world.store as unknown as Record<string, unknown>)[method] = async (phone: string) => {
      const result = await original(phone);
      move();
      return result;
    };
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: a client text is authorized for the expected client in one step", () => {
  it("never texts Kyle's reply to a number moved to another client mid-send", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    moveNumberAfterAnyLookup(world);
    vi.spyOn(console, "info").mockImplementation(() => {});

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    // Whatever went out went to a number Acme owned when it was sent.
    expect(world.ownerAtSend.every((owner) => owner === "org-1")).toBe(true);
    // Nothing reaches Globex, by text or email.
    expect(world.mailer.sent.flatMap((email) => email.to)).not.toContain("ops@globex.example");
    // Acme heard it once: by text, or by email when the text wasn't sent.
    const texted = world.sms.sent.filter((m) => m.body === "On it.").length;
    const emailed = world.mailer.sentOf("reply").length;
    expect(texted + emailed).toBe(1);
  });

  it("never texts the Done notice to a number moved to another client mid-send", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    moveNumberAfterAnyLookup(world);
    vi.spyOn(console, "info").mockImplementation(() => {});

    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(world.ownerAtSend.every((owner) => owner === "org-1")).toBe(true);
    const texted = world.sms.sent.filter((m) => m.body === doneText(ticket.number)).length;
    expect(texted + world.mailer.sentOf("done").length).toBe(1);
    expect(world.mailer.sent.flatMap((email) => email.to)).not.toContain("ops@globex.example");
  });

  it("records each authorized text and what became of it", async () => {
    const world = setup();
    const ticket = await textTicket(world);

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(world.store.outboundTexts).toEqual([
      expect.objectContaining({
        ticketId: ticket.id,
        organizationId: "org-1",
        to: janePhone,
        kind: "reply",
        outcome: "sent",
        providerMessageId: expect.any(String),
      }),
    ]);
  });

  it("emails instead when the number was moved before the authorization", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    world.store.removeContactPhone(janePhone);
    world.store.addContactPhone({ organizationId: "org-2", contactName: "Ops", phoneE164: janePhone });
    vi.spyOn(console, "info").mockImplementation(() => {});

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(world.sms.sent).toEqual([]);
    expect(world.store.outboundTexts).toEqual([]);
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.example"], body: "On it." }),
    ]);
  });

  it("emails instead when the gateway sends nothing, and records it as not sent", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    world.sms.disabled = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(world.mailer.sentOf("done")).toHaveLength(1);
    expect(world.store.outboundTexts).toEqual([
      expect.objectContaining({ kind: "done", outcome: "not_sent", providerMessageId: null }),
    ]);
  });
});

describe("ticket desk: a client text is re-checked right before the send", () => {
  /** Runs `change` right after the first authorization returns, before the send. */
  function afterAuthorization(world: ReturnType<typeof setup>, change: () => void) {
    const authorize = world.store.authorizeClientText.bind(world.store);
    world.store.authorizeClientText = async (input) => {
      const result = await authorize(input);
      change();
      return result;
    };
  }

  const changes = {
    "moved to another client": (world: ReturnType<typeof setup>) => {
      const phone = world.store.contactPhones.find((entry) => entry.phoneE164 === janePhone)!;
      phone.organizationId = "org-2";
    },
    "removed": (world: ReturnType<typeof setup>) => world.store.removeContactPhone(janePhone),
    "set to texting off": (world: ReturnType<typeof setup>) => {
      world.store.contactPhones.find((entry) => entry.phoneE164 === janePhone)!.textingEnabled = false;
    },
    "opted out": (world: ReturnType<typeof setup>) => {
      world.store.smsConsents.push({
        phoneE164: janePhone,
        occurredAt: "2026-12-02T15:00:00.000Z",
        consent: false,
        keyword: "STOP",
      });
    },
  };

  for (const [label, change] of Object.entries(changes)) {
    it(`emails Kyle's reply when the number is ${label} between the authorization and the send`, async () => {
      const world = setup();
      const ticket = await textTicket(world);
      afterAuthorization(world, () => change(world));
      vi.spyOn(console, "info").mockImplementation(() => {});

      await world.desk.recordKyleReply({
        ticketId: ticket.id,
        author: kyle,
        body: "On it.",
        channel: "portal",
        visibility: "public",
      });

      expect(world.sms.sent).toEqual([]);
      expect(world.mailer.sentOf("reply")).toEqual([
        expect.objectContaining({ to: ["jane@acme.example"], body: "On it." }),
      ]);
      expect(world.store.outboundTexts).toEqual([expect.objectContaining({ outcome: "revoked" })]);
    });
  }

  it("emails the Done notice when the number moves between the authorization and the send", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    afterAuthorization(world, () => changes["moved to another client"](world));
    vi.spyOn(console, "info").mockImplementation(() => {});

    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sentOf("done")).toEqual([expect.objectContaining({ to: ["jane@acme.example"] })]);
    expect(world.mailer.sent.flatMap((email) => email.to)).not.toContain("ops@globex.example");
  });

  it("emails when the re-check itself fails", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    vi.spyOn(world.store, "confirmClientText").mockRejectedValueOnce(new Error("db blip"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it.",
      channel: "portal",
      visibility: "public",
    });

    expect(world.sms.sent).toEqual([]);
    expect(world.mailer.sentOf("reply")).toHaveLength(1);
  });
});
