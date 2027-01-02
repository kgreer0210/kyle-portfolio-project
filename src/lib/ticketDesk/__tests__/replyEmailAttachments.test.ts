import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SafeOperationError } from "@/lib/safeError";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { createTestDesk, testAdminEmail, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const kyle = { id: "admin-1", email: testAdminEmail };
const jane = { id: "user-1", email: "jane@acme.com" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [jane.email],
    primaryContactEmail: "owner@acme.com",
  });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });
  return world;
}
type World = ReturnType<typeof setup>;

const file = (name: string) => new File(["data"], name, { type: "application/pdf" });
const portalTicket = (world: World) => world.store.seedTicket({ organizationId: "org-1", channel: "portal" });

async function reply(world: World, ticketId: string, names = ["quote.pdf", "plan.pdf"], visibility: "public" | "internal" = "public") {
  const result = await world.desk.recordKyleReply({
    ticketId, author: kyle, body: "See attached", channel: "portal", visibility, files: names.map(file),
  });
  if (result.status !== "posted") throw new Error(`expected a posted reply, got ${result.status}`);
  return result.messageId;
}
const retry = (world: World, ticketId: string, messageId: string, author = kyle) =>
  world.desk.retryReplyDelivery({ ticketId, messageId, author });
const delivery = (world: World, messageId: string) => world.store.deliveries.find((row) => row.messageId === messageId);
const mentioned = (world: World) =>
  world.mailer.sent.map((email) => [email.audience, email.kind === "reply" ? (email.attachmentNames ?? []) : []]);
const both = [["portal", ["quote.pdf", "plan.pdf"]], ["direct", ["quote.pdf", "plan.pdf"]]];
const clientTexts = (world: World) => world.sms.sent.filter((message) => message.to !== testKylePhone);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ticket desk: attachments named in a reply email", () => {
  it("names only this reply's files, for both audiences", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    await reply(world, ticket.id, ["private.pdf"], "internal");
    await reply(world, ticket.id);
    await reply(world, ticket.id, []);
    expect(mentioned(world)).toEqual([...both, ["portal", []], ["direct", []]]);
  });

  it("names only the files that were stored when an upload fails partway", async () => {
    const world = setup();
    const attach = world.store.attachFiles.bind(world.store);
    world.store.attachFiles = async (input) => {
      await attach({ ...input, files: input.files.slice(0, 1) });
      throw new Error("upload failed");
    };
    await reply(world, portalTicket(world).id);
    expect(mentioned(world)).toEqual([["portal", ["quote.pdf"]], ["direct", ["quote.pdf"]]]);
  });

  it("names the same files on a retry, even one another admin starts", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["direct"];
    const id = await reply(world, ticket.id);
    world.mailer.refusing = [];
    expect(await retry(world, ticket.id, id, { id: "admin-2", email: "other@example.com" })).toEqual({ status: "sent" });
    expect(mentioned(world)).toEqual(both);
  });

  it("leaves out files someone else put on the reply", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.mailer.refusing = ["portal", "direct"];
    const id = await reply(world, ticket.id);
    await world.store.attachFiles({
      ticketId: ticket.id, organizationId: "org-1", uploadedBy: jane.id, visibility: "public", files: [file("planted.pdf")], messageId: id,
    });
    world.mailer.refusing = [];
    await retry(world, ticket.id, id);
    expect(mentioned(world)).toEqual(both);
  });

  it("holds the email for a retry when the files can't be looked up", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    world.store.failAttachmentLookup = true;
    const id = await reply(world, ticket.id);
    expect(world.mailer.sent).toEqual([]);
    expect(delivery(world, id)).toMatchObject({ status: "failed", failure: "email" });
    world.store.failAttachmentLookup = false;
    expect(await retry(world, ticket.id, id)).toEqual({ status: "sent" });
    expect(mentioned(world)).toEqual(both);
  });

  it("texts only Kyle's words, and names the files when the reply falls back to email", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    expect(
      await world.desk.receiveClientText({ from: janePhone, body: "Any news?", providerMessageId: "SMin1", mediaCount: 0 }),
    ).toMatchObject({ status: "joined" });

    world.store.failAttachmentLookup = true;
    const texted = await reply(world, ticket.id);
    expect(clientTexts(world).map((message) => message.body)).toEqual(["See attached"]);
    expect(delivery(world, texted)).toMatchObject({ status: "sent" });

    world.store.failAttachmentLookup = false;
    world.sms.failing = true;
    await reply(world, ticket.id);
    expect(mentioned(world)).toEqual(both);
  });

  it("names a client's files in the copy to their colleagues, and still sends it when the lookup fails", async () => {
    const world = setup();
    const ticket = portalTicket(world);
    const input = { ticketId: ticket.id, author: jane, body: "Here", channel: "portal" as const, files: [file("quote.pdf")] };
    await world.desk.recordClientReply(input);
    world.store.failAttachmentLookup = true;
    expect(await world.desk.recordClientReply(input)).toMatchObject({ status: "posted" });
    expect(mentioned(world)).toEqual([["direct", ["quote.pdf"]], ["direct", []]]);
  });
});

describe("Supabase ticket store: a reply's attachments", () => {
  function storeWith(data: unknown, error: unknown = null) {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      order: () => builder,
      maybeSingle: async () => ({ data: { author_id: "kyle" }, error: null }),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data, error }).then(resolve),
    };
    const from = vi.fn(() => builder);
    const store = createSupabaseTicketStore({ from } as unknown as Parameters<typeof createSupabaseTicketStore>[0]);
    return { store, filters, from };
  }
  const input = { ticketId: "t", organizationId: "o", messageId: "m" };

  it("lists the public files the reply's author stored on it", async () => {
    const { store, filters, from } = storeWith([
      { file_name: "quote.pdf", uploaded_by: "kyle" },
      { file_name: "planted.pdf", uploaded_by: "jane" },
    ]);
    expect(await store.listReplyAttachmentNames(input)).toEqual(["quote.pdf"]);
    expect(from).toHaveBeenCalledWith("ticket_attachments");
    expect(filters).toEqual(
      expect.arrayContaining([["ticket_id", "t"], ["organization_id", "o"], ["message_id", "m"], ["visibility", "public"]]),
    );
  });

  it("throws a content-free error when the lookup fails", async () => {
    const { store } = storeWith(null, { code: "XX000", message: "quote.pdf" });
    await expect(store.listReplyAttachmentNames(input)).rejects.toBeInstanceOf(SafeOperationError);
  });
});
