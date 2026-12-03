import { describe, expect, it, vi } from "vitest";
import { createSupabaseTicketStore, welcomeContactNumbers } from "@/lib/ticketDesk/production";

type StoreClient = Parameters<typeof createSupabaseTicketStore>[0];

const ticketRow = {
  id: "11111111-1111-4111-8111-111111111111",
  number: 42,
  organization_id: "22222222-2222-4222-8222-222222222222",
  created_by: null,
  type: "request",
  channel: "text",
  status: "open",
  priority: "normal",
  category: null,
  title: "Synthetic title",
  description: "Synthetic description",
  done_at: null,
  last_activity_at: "2026-12-02T15:00:00+00:00",
  ai_triaged_at: null,
  created_at: "2026-12-02T15:00:00+00:00",
  updated_at: "2026-12-02T15:00:00.123456+00:00",
  organizations: { name: "Acme" },
};

function storeWith(rpcResult: { data: unknown; error: unknown }) {
  const rpc = vi.fn(async () => rpcResult);
  // Any table read would be a second round trip that can fail after the commit.
  const from = vi.fn(() => {
    throw new Error("unexpected table read");
  });
  const store = createSupabaseTicketStore({ rpc, from } as unknown as StoreClient);
  return { store, rpc, from };
}

const claim = {
  providerMessageId: "SMsynthetic1",
  fromNumber: "+14785550188",
  receivedAt: "2026-12-02T15:00:00.000Z",
};

describe("Supabase ticket store: openTextTicket", () => {
  it("returns the Ticket the RPC created, with no separate read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "opened", out_ticket: ticketRow }],
      error: null,
    });

    const result = await store.openTextTicket({
      claim,
      organizationId: ticketRow.organization_id,
      title: "Synthetic title",
      description: "Synthetic description",
      joinSince: "2026-11-29T15:00:00.000Z",
    });

    expect(result).toEqual({
      status: "opened",
      ticket: expect.objectContaining({
        id: ticketRow.id,
        number: 42,
        organizationName: "Acme",
        channel: "text",
        revision: ticketRow.updated_at,
      }),
    });
    expect(rpc).toHaveBeenCalledWith(
      "desk_open_text_ticket",
      expect.objectContaining({ p_join_since: "2026-11-29T15:00:00.000Z" }),
    );
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["duplicate", "rerouted"] as const)("maps %s", async (status) => {
    const { store } = storeWith({ data: [{ out_status: status, out_ticket: null }], error: null });
    const result = await store.openTextTicket({
      claim,
      organizationId: ticketRow.organization_id,
      title: "t",
      description: "d",
      joinSince: "2026-11-29T15:00:00.000Z",
    });
    expect(result).toEqual({ status });
  });

  it("maps join to the Ticket the re-check found, with no separate read", async () => {
    const { store, from } = storeWith({ data: [{ out_status: "join", out_ticket: ticketRow }], error: null });
    const result = await store.openTextTicket({
      claim,
      organizationId: ticketRow.organization_id,
      title: "t",
      description: "d",
      joinSince: "2026-11-29T15:00:00.000Z",
    });
    expect(result).toEqual({ status: "join", ticket: expect.objectContaining({ id: ticketRow.id, number: 42 }) });
    expect(from).not.toHaveBeenCalled();
  });
});

describe("Supabase ticket store: appendClientText", () => {
  it("passes the expected client and maps each outcome", async () => {
    const { store, rpc } = storeWith({
      data: [{ out_status: "appended", out_message_id: "m-1", out_previous_status: "done" }],
      error: null,
    });
    const result = await store.appendClientText({
      claim,
      organizationId: ticketRow.organization_id,
      ticketId: ticketRow.id,
      body: "Synthetic body",
    });
    expect(result).toEqual({ status: "appended", messageId: "m-1", previousStatus: "done" });
    expect(rpc).toHaveBeenCalledWith(
      "desk_append_client_text",
      expect.objectContaining({ p_organization_id: ticketRow.organization_id, p_ticket_id: ticketRow.id }),
    );

    for (const status of ["duplicate", "rerouted"] as const) {
      const { store: other } = storeWith({
        data: [{ out_status: status, out_message_id: null, out_previous_status: null }],
        error: null,
      });
      expect(
        await other.appendClientText({ claim, organizationId: "o", ticketId: "t", body: "b" }),
      ).toEqual({ status });
    }
  });
});

describe("Supabase ticket store: splitText and assignUnmatchedTexts", () => {
  it("splitText returns the new Ticket the RPC created, with no separate read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ ticket_id: ticketRow.id, ticket_number: 42, reply_message_id: "m-1", out_ticket: ticketRow }],
      error: null,
    });

    const result = await store.splitText({
      claim: { providerMessageId: "SMkyle", body: "#new", receivedAt: claim.receivedAt },
      messageId: "m-0",
      fromTicketId: "33333333-3333-4333-8333-333333333333",
      title: "Synthetic title",
      reply: null,
      at: claim.receivedAt,
    });

    expect(result).toEqual({
      ticket: expect.objectContaining({ id: ticketRow.id, number: 42, organizationName: "Acme" }),
      replyMessageId: "m-1",
    });
    expect(rpc).toHaveBeenCalledWith("desk_split_text", expect.any(Object));
    expect(from).not.toHaveBeenCalled();
  });

  it("splitText maps no row to null", async () => {
    const { store } = storeWith({ data: [], error: null });
    const result = await store.splitText({
      claim: { providerMessageId: "SMkyle", body: "#new", receivedAt: claim.receivedAt },
      messageId: "m-0",
      fromTicketId: "t",
      title: "t",
      reply: null,
      at: claim.receivedAt,
    });
    expect(result).toBeNull();
  });

  it("assignUnmatchedTexts returns the assigned Ticket the RPC created, with no separate read", async () => {
    const { store, from } = storeWith({
      data: [{ out_status: "assigned", out_ticket_id: ticketRow.id, out_saved_contact: true, out_ticket: ticketRow }],
      error: null,
    });

    const result = await store.assignUnmatchedTexts({
      unmatchedTextId: "u-1",
      organizationId: ticketRow.organization_id,
      contactName: "Jane",
      titles: {},
      at: claim.receivedAt,
    });

    expect(result).toEqual({
      status: "assigned",
      ticket: expect.objectContaining({ id: ticketRow.id, organizationName: "Acme" }),
      savedContact: true,
    });
    expect(from).not.toHaveBeenCalled();
  });
});

describe("Supabase ticket store: authorizeClientText", () => {
  it("authorizes in one RPC with the expected client, and no table read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "authorized", out_to_number: "+14785550188", out_outbound_id: "o-1" }],
      error: null,
    });

    const result = await store.authorizeClientText({
      ticketId: ticketRow.id,
      organizationId: ticketRow.organization_id,
      kind: "done",
      at: claim.receivedAt,
    });

    expect(result).toEqual({ status: "authorized", to: "+14785550188", outboundId: "o-1" });
    expect(rpc).toHaveBeenCalledWith("desk_authorize_client_text", {
      p_ticket_id: ticketRow.id,
      p_organization_id: ticketRow.organization_id,
      p_kind: "done",
      p_at: claim.receivedAt,
    });
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["wrong_client", "no_number", "not_client_number", "texting_off", "opted_out"] as const)(
    "maps %s",
    async (status) => {
      const { store } = storeWith({
        data: [{ out_status: status, out_to_number: null, out_outbound_id: null }],
        error: null,
      });
      const result = await store.authorizeClientText({
        ticketId: "t",
        organizationId: "o",
        kind: "reply",
        at: claim.receivedAt,
      });
      expect(result).toEqual({ status });
    },
  );
});

describe("welcomeContactNumbers", () => {
  it("keeps welcoming the other numbers when one throws, logging no number", async () => {
    const phones = ["+14785550101", "+14785550102", "+14785550103"];
    const tried: string[] = [];
    const logged: unknown[][] = [];
    const error = vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const desk = {
      async welcomeContactNumber(phone: string) {
        tried.push(phone);
        if (phone === phones[0]) throw new Error(`Twilio rejected ${phone}`);
        return { status: "sent" as const };
      },
    };

    await welcomeContactNumbers(phones, () => desk);

    expect(tried).toEqual(phones);
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain("4785550101");
    error.mockRestore();
  });
});
