import { describe, expect, it, vi } from "vitest";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";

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
    expect(rpc).toHaveBeenCalledWith("desk_open_text_ticket", expect.any(Object));
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["duplicate", "rerouted"] as const)("maps %s", async (status) => {
    const { store } = storeWith({ data: [{ out_status: status, out_ticket: null }], error: null });
    const result = await store.openTextTicket({
      claim,
      organizationId: ticketRow.organization_id,
      title: "t",
      description: "d",
    });
    expect(result).toEqual({ status });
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
