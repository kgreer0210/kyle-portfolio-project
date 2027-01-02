import { describe, expect, it, vi } from "vitest";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";

function storeWith(data: unknown) {
  const rpc = vi.fn(async () => ({ data, error: null }));
  const store = createSupabaseTicketStore({ rpc } as unknown as Parameters<typeof createSupabaseTicketStore>[0]);
  return { store, rpc };
}

const seen = { throughId: "cm-1", textCount: 4 };
const sent = expect.objectContaining({ p_seen_through_id: "cm-1", p_seen_count: 4 });
const group = { organizationId: "o", pendingGroupId: "g", seen };
const at = "2027-01-02T12:00:00.000Z";

describe("Supabase ticket store: texts the Inbox page showed", () => {
  it("passes them to every Inbox action and maps a refusal", async () => {
    const rows = storeWith([{ out_status: "stale_view" }]);
    const stale = { status: "stale_view" };
    expect(
      await rows.store.startConversationReply({
        organizationId: "o", requestId: "r", body: "hi", authorId: "a", expectedTo: null, seen, fromNumber: "+14787775799", at,
      }),
    ).toEqual(stale);
    expect(await rows.store.convertPendingGroup({ ...group, title: "T", at })).toEqual(stale);
    expect(await rows.store.attachPendingGroup({ ...group, ticketId: "t", at })).toEqual(stale);
    expect(rows.rpc.mock.calls).toEqual([
      ["desk_start_conversation_reply", sent],
      ["desk_convert_pending_texts", sent],
      ["desk_attach_pending_texts", sent],
    ]);

    const scalar = storeWith("stale_view");
    expect(await scalar.store.archivePendingGroup(group)).toBe("stale_view");
    expect(scalar.rpc).toHaveBeenCalledWith("desk_archive_pending_group", sent);
  });
});
