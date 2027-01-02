import { describe, expect, it, vi } from "vitest";
import { SafeOperationError } from "@/lib/safeError";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";

function storeWith(data: unknown, error: unknown = null) {
  const rpc = vi.fn(async () => ({ data, error }));
  const store = createSupabaseTicketStore({ rpc } as unknown as Parameters<typeof createSupabaseTicketStore>[0]);
  return { store, rpc };
}

const at = "2027-01-02T12:00:00.000Z";
const outcome = { status: "failed" as const, failure: "email" as const, emailedAudiences: ["portal" as const] };

describe("Supabase ticket store: deliveries", () => {
  it("records an outcome", async () => {
    const { store, rpc } = storeWith(null);
    await store.recordDelivery({ ...outcome, ticketId: "t", messageId: "m", kind: "reply", doneAt: null, at });
    expect(rpc).toHaveBeenCalledWith("desk_record_ticket_delivery", {
      p_ticket_id: "t",
      p_message_id: "m",
      p_kind: "reply",
      p_status: "failed",
      p_failure: "email",
      p_emailed_audiences: ["portal"],
      p_done_at: null,
      p_at: at,
    });
  });

  it("claims a reply by message and a Done notice by delivery", async () => {
    const { store, rpc } = storeWith([
      { out_status: "claimed", out_delivery_id: "d", out_attempt: 2, out_emailed_audiences: ["portal"], out_body: "Hi", out_done_at: null },
    ]);
    expect(await store.claimDelivery({ ticketId: "t", messageId: "m", at })).toEqual({
      status: "claimed",
      deliveryId: "d",
      attempt: 2,
      emailedAudiences: ["portal"],
      body: "Hi",
      doneAt: null,
    });
    expect(rpc).toHaveBeenLastCalledWith("desk_claim_ticket_delivery", {
      p_ticket_id: "t", p_message_id: "m", p_delivery_id: null, p_max_attempts: null, p_at: at,
    });
    await store.claimDelivery({ ticketId: "t", deliveryId: "d", maxAttempts: 4, at });
    expect(rpc).toHaveBeenLastCalledWith("desk_claim_ticket_delivery", {
      p_ticket_id: "t", p_message_id: null, p_delivery_id: "d", p_max_attempts: 4, p_at: at,
    });
  });

  it("passes on a refused claim and throws on anything unexpected", async () => {
    const input = { ticketId: "t", messageId: "m", at };
    expect(await storeWith([{ out_status: "in_flight" }]).store.claimDelivery(input)).toEqual({ status: "in_flight" });
    await expect(storeWith([]).store.claimDelivery(input)).rejects.toBeInstanceOf(SafeOperationError);
    await expect(storeWith(null, { code: "XX000" }).store.claimDelivery(input)).rejects.toBeInstanceOf(SafeOperationError);
  });

  it("finishes a claim and lists failed Done notices", async () => {
    const finish = storeWith(true);
    expect(await finish.store.finishDelivery({ ...outcome, deliveryId: "d", attempt: 2, at })).toBe(true);
    expect(finish.rpc).toHaveBeenCalledWith("desk_finish_ticket_delivery", {
      p_delivery_id: "d", p_attempt: 2, p_status: "failed", p_failure: "email", p_emailed_audiences: ["portal"], p_at: at,
    });
    const list = storeWith([{ out_delivery_id: "d", out_ticket_id: "t" }]);
    expect(
      await list.store.listFailedDoneNotices({ createdAfter: at, updatedBefore: at, maxAttempts: 4, limit: 20 }),
    ).toEqual([{ deliveryId: "d", ticketId: "t" }]);
    expect(list.rpc).toHaveBeenCalledWith("desk_list_failed_done_notices", {
      p_created_after: at, p_updated_before: at, p_max_attempts: 4, p_limit: 20,
    });
  });
});
