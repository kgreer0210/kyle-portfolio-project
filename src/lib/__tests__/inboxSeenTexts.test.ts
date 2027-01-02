import type { ReactElement } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { CONVERSATION_TEXT_LIMIT, loadInboxConversation } from "@/lib/inbox";

const auth = vi.hoisted(() => ({ requireAdminUser: vi.fn() }));
vi.mock("@/lib/auth", () => auth);
vi.mock("next/navigation", () => ({ notFound: vi.fn(), useRouter: () => ({ refresh: () => {} }) }));
import ConversationPage from "@/app/admin/inbox/[organizationId]/page";

type Row = Record<string, unknown>;

/** In-memory stand-in for the admin's PostgREST reads, ordered as the database orders. */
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

const org = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (n: number) => new Date(Date.UTC(2027, 0, 2, 0, n)).toISOString();

function text(n: number, fields: Row = {}): Row {
  return {
    id: id(n),
    organization_id: org,
    direction: "in",
    body: `text ${n}`,
    from_number: "+14785550101",
    created_at: at(n),
    pending_state: "pending",
    pending_group_id: "g-1",
    ticket_id: null,
    tickets: null,
    ...fields,
  };
}
const out = (n: number) => text(n, { direction: "out", pending_state: null, pending_group_id: null });
const database = (texts: Row[]) =>
  fakeDatabase({ organizations: [{ id: org, name: "Acme" }], text_conversation_messages: texts });

describe("the client texts an Inbox page showed", () => {
  it("names the newest client text, skipping Kyle's own, and counts the client's texts up to it", async () => {
    const db = database([text(1, { pending_state: "converted", ticket_id: "t" }), text(2), out(3)]);
    expect((await loadInboxConversation(db, org))?.seen).toEqual({ throughId: id(2), textCount: 2 });
  });

  it("keeps the database's order within one millisecond", async () => {
    const db = database([
      text(2, { created_at: "2027-01-02T10:00:00.000001+00:00" }),
      text(1, { created_at: "2027-01-02T10:00:00.000002+00:00" }),
    ]);
    expect((await loadInboxConversation(db, org))?.seen).toEqual({ throughId: id(1), textCount: 2 });
  });

  it("counts client texts older than the ones shown", async () => {
    const texts = Array.from({ length: CONVERSATION_TEXT_LIMIT + 5 }, (_, n) => text(n + 1));
    expect((await loadInboxConversation(database(texts), org))?.seen).toEqual({
      throughId: id(CONVERSATION_TEXT_LIMIT + 5),
      textCount: CONVERSATION_TEXT_LIMIT + 5,
    });
  });

  it("falls back to the newest client text when only Kyle's texts are shown", async () => {
    const texts = [text(1), text(2), ...Array.from({ length: CONVERSATION_TEXT_LIMIT }, (_, n) => out(n + 3))];
    expect((await loadInboxConversation(database(texts), org))?.seen).toEqual({ throughId: id(2), textCount: 2 });
  });

  it("is null with no client text", async () => {
    expect((await loadInboxConversation(database([out(1)]), org))?.seen).toBeNull();
  });

  it("is handed to the conversation page's chat", async () => {
    auth.requireAdminUser.mockResolvedValue({ supabase: database([text(1)]) });
    const page = (await ConversationPage({ params: Promise.resolve({ organizationId: org }) })) as ReactElement<{
      children: ReactElement<{ seen: unknown }>;
    }>;
    expect(page.props.children.props.seen).toEqual({ throughId: id(1), textCount: 1 });
  });
});
