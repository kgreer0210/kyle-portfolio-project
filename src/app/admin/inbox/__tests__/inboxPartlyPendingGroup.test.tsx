// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { SupabaseClient } from "@supabase/supabase-js";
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

const database = (texts: Row[]) =>
  fakeDatabase({
    organizations: [{ id: org, name: "Acme" }],
    text_conversation_messages: texts,
    tickets: [{ id: "t-1", organization_id: org, number: 12, title: "Contact form", status: "done" }],
  });
const handled = (n: number, state = "answered") => text(n, { pending_state: state });

async function open(texts: Row[]) {
  auth.requireAdminUser.mockResolvedValue({ supabase: database(texts) });
  return render(await ConversationPage({ params: Promise.resolve({ organizationId: org }) }));
}

afterEach(cleanup);

describe("a Pending group with only some texts still pending", () => {
  it("counts the pending texts apart from all the texts Convert would move", async () => {
    const older = Array.from({ length: CONVERSATION_TEXT_LIMIT }, (_, n) => handled(n + 1));
    const group = (await loadInboxConversation(database([...older, text(CONVERSATION_TEXT_LIMIT + 1)]), org))?.openGroup;
    expect(group).toMatchObject({ textCount: CONVERSATION_TEXT_LIMIT + 1, pendingCount: 1, pending: true });
  });

  it("shows both counts in the action bar", async () => {
    await open([handled(1), handled(2), handled(3, "archived"), text(4)]);
    expect(screen.getByText("1 pending text · 4 texts in no Ticket")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "No reply needed" })).toBeInTheDocument();
  });

  it("says in both panels that every text in the group moves", async () => {
    await open([handled(1), text(2), text(3)]);
    expect(screen.getByText("2 pending texts · 3 texts in no Ticket")).toBeInTheDocument();
    for (const name of ["Convert to Ticket", "Add to Ticket"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(within(screen.getByRole("dialog", { name })).getByText(/All 3 texts in this group/)).toBeInTheDocument();
    }
  });

  it("keeps the plain labels when the whole group, or none of it, is pending", async () => {
    await open([text(1), text(2)]);
    expect(screen.getByText("2 pending texts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Convert to Ticket" }));
    expect(screen.queryByText(/texts in this group/)).toBeNull();
    cleanup();
    await open([handled(1), handled(2)]);
    expect(screen.getByText("2 texts in no Ticket")).toBeInTheDocument();
  });
});
