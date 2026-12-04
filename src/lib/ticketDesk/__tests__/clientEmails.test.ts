import { describe, expect, it } from "vitest";
import { createTestDesk, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };

/** A client created contact-only: a primary contact email, no portal invite. */
function setup(primaryContactEmail = "jane@acme.com", memberEmails: string[] = []) {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails,
    primaryContactEmail,
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}

async function textTicket(world: ReturnType<typeof setup>) {
  const ticket = world.store.seedTextTicket({
    organizationId: "org-1",
    fromNumber: janePhone,
    title: "can you swap the hero image?",
    description: "can you swap the hero image?",
  });
  return ticket;
}

function clientTexts(world: ReturnType<typeof setup>) {
  return world.sms.sent.filter((message) => message.to !== testKylePhone);
}

describe("ticket desk: email fallback for a client with no portal members", () => {
  it("emails Kyle's reply to the primary contact when the text is suppressed", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    await world.store.recordTextKeywordConsent({
      phoneE164: janePhone,
      consent: false,
      keyword: "STOP",
      occurredAt: "2026-12-02T15:30:00.000Z",
    });

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "Swapped it",
      channel: "portal",
      visibility: "public",
    });

    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], audience: "direct", body: "Swapped it" }),
    ]);
  });

  it("emails Kyle's reply to the primary contact when the text fails", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    await world.desk.receiveClientText({ from: janePhone, body: "any news?", providerMessageId: "SMin2", mediaCount: 0 });
    world.sms.failing = true;

    const result = await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it",
      channel: "text",
      visibility: "public",
    });

    expect(result).toMatchObject({ status: "posted" });
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], audience: "direct", body: "On it" }),
    ]);
  });

  it("emails the Done notice to the primary contact when the text isn't sent", async () => {
    const world = setup();
    const ticket = await textTicket(world);
    world.sms.disabled = true;

    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(clientTexts(world)).toEqual([]);
    expect(world.mailer.sentOf("done")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], audience: "direct" }),
    ]);
  });

  it("emails the Done notice for a Portal Ticket to members and the primary contact, once each", async () => {
    const world = setup("Jane@Acme.com", ["jane@acme.com", "bob@acme.com"]);
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });

    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    // The primary contact is a member's address: one portal email.
    expect(world.mailer.sentOf("done")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com", "bob@acme.com"], audience: "portal" }),
    ]);
  });

  it("emails portal members and a non-member primary contact separately, by audience", async () => {
    const world = setup("owner@acme.com", ["jane@acme.com"]);
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it",
      channel: "portal",
      visibility: "public",
    });
    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    // Members may answer by email; the primary contact has no portal
    // account (inbound email would refuse it), so it gets the direct email.
    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], audience: "portal", body: "On it" }),
      expect.objectContaining({ to: ["owner@acme.com"], audience: "direct", body: "On it" }),
    ]);
    expect(world.mailer.sentOf("done")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"], audience: "portal" }),
      expect.objectContaining({ to: ["owner@acme.com"], audience: "direct" }),
    ]);
  });

  it("never emails a reply back to its author, whatever the case of the address", async () => {
    const world = setup("Kyle@KYGRSolutions.com", ["jane@acme.com"]);
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });

    await world.desk.recordKyleReply({
      ticketId: ticket.id,
      author: kyle,
      body: "On it",
      channel: "portal",
      visibility: "public",
    });

    expect(world.mailer.sentOf("reply")).toEqual([
      expect.objectContaining({ to: ["jane@acme.com"] }),
    ]);
  });

  it("sends nothing to a client with no primary contact email and no members", async () => {
    const world = setup("");
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });

    await world.desk.setTicketState({ ticketId: ticket.id, status: "done", actorId: kyle.id });

    expect(world.mailer.sent).toEqual([]);
  });
});
