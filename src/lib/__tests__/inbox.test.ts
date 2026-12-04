import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { CONVERSATION_TEXT_LIMIT, loadInboxConversation } from "@/lib/inbox";

type Row = Record<string, unknown>;

/**
 * A small in-memory stand-in for the admin's PostgREST connection: each
 * table's rows, with the filters, ordering, limits and ranges the Inbox
 * reads use, applied the way the database would (code-unit order).
 */
function fakeDatabase(tables: Record<string, Row[]>) {
  function compare(a: unknown, b: unknown): number {
    if (a === b) return 0;
    if (a === null || a === undefined) return 1;
    if (b === null || b === undefined) return -1;
    return (a as string | number) < (b as string | number) ? -1 : 1;
  }
  function query(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let window: [number, number] | null = null;
    const run = () => {
      let rows = (tables[table] ?? []).filter((row) => filters.every((keep) => keep(row)));
      rows = [...rows].sort((a, b) => {
        for (const { column, ascending } of orders) {
          const order = compare(a[column], b[column]);
          if (order) return ascending ? order : -order;
        }
        return 0;
      });
      if (window) rows = rows.slice(window[0], window[1] + 1);
      return rows;
    };
    const builder = {
      select: () => builder,
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      is(column: string, value: unknown) {
        filters.push((row) => (row[column] ?? null) === value);
        return builder;
      },
      not(column: string, operator: string, value: unknown) {
        if (operator !== "is") throw new Error(`unsupported not.${operator}`);
        filters.push((row) => (row[column] ?? null) !== value);
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      order(column: string, options?: { ascending?: boolean }) {
        orders.push({ column, ascending: options?.ascending ?? true });
        return builder;
      },
      limit(count: number) {
        window = [0, count - 1];
        return builder;
      },
      range(from: number, to: number) {
        window = [from, to];
        return builder;
      },
      maybeSingle: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
      then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
        return Promise.resolve({ data: run(), error: null }).then(resolve, reject);
      },
    };
    return builder;
  }
  return { from: query } as unknown as SupabaseClient;
}

const org = "org-1";
const jane = "+14785550101";
const sam = "+14785550102";

let next = 0;
function text(fields: Partial<Row> & { created_at: string }): Row {
  next += 1;
  return {
    id: `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`,
    organization_id: org,
    direction: "in",
    body: `text ${next}`,
    from_number: jane,
    pending_state: null,
    pending_group_id: null,
    ticket_id: null,
    tickets: null,
    delivery_status: null,
    delivery_error_code: null,
    retry_of_id: null,
    ...fields,
  };
}

function database(texts: Row[]) {
  return fakeDatabase({
    organizations: [{ id: org, name: "Acme" }],
    contact_phone_numbers: [
      { organization_id: org, phone_e164: jane, contact_name: "Jane" },
      { organization_id: org, phone_e164: sam, contact_name: "Sam" },
    ],
    text_conversation_messages: texts,
  });
}

describe("loadInboxConversation", () => {
  it("replies to the number that last texted even when it is older than the texts shown", async () => {
    const texts = [
      text({ created_at: "2026-12-01T09:00:00+00:00", from_number: sam }),
      text({ created_at: "2026-12-01T10:00:00+00:00", from_number: jane }),
      ...Array.from({ length: CONVERSATION_TEXT_LIMIT }, (_, index) =>
        text({
          created_at: new Date(Date.parse("2026-12-02T00:00:00Z") + index * 60_000).toISOString(),
          direction: "out",
          from_number: "+14787775799",
        }),
      ),
    ];

    const conversation = await loadInboxConversation(database(texts), org);

    expect(conversation?.texts.some((entry) => entry.direction === "in")).toBe(false);
    expect(conversation?.replyNumber).toBe(jane);
  });

  it("breaks a tie between two numbers texting at the same moment as the desk does (higher id)", async () => {
    const at = "2026-12-01T10:00:00+00:00";
    const first = text({ created_at: at, from_number: jane });
    const second = text({ created_at: at, from_number: sam });

    const conversation = await loadInboxConversation(database([second, first]), org);

    expect(conversation?.replyNumber).toBe(sam);
  });

  it("orders pending texts and groups by their moment in time, not by how the timestamp is written", async () => {
    // 10:00-05:00 is 15:00 UTC: later than 14:45 UTC, though it reads earlier.
    const texts = [
      text({ created_at: "2026-12-04T14:30:00+00:00", pending_state: "pending", pending_group_id: "g-early" }),
      text({ created_at: "2026-12-04T10:00:00-05:00", pending_state: "pending", pending_group_id: "g-late" }),
      text({ created_at: "2026-12-04T14:00:00+00:00", pending_state: "answered", pending_group_id: "g-oldest" }),
      text({ created_at: "2026-12-04T09:45:00-05:00", pending_state: "answered", pending_group_id: "g-middle" }),
    ];

    const conversation = await loadInboxConversation(database(texts), org);

    expect(conversation?.pendingGroupId).toBe("g-late");
    expect(conversation?.openGroup?.id).toBe("g-late");
    expect(conversation?.earlierGroups.map((group) => group.id)).toEqual(["g-middle", "g-early", "g-oldest"]);
  });
});
