// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/** What each table read answers, by table name. */
const tables = vi.hoisted(() => ({ rows: {} as Record<string, unknown> }));
const auth = vi.hoisted(() => ({ requireAdminUser: vi.fn() }));
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/auth", () => auth);
vi.mock("next/navigation", () => ({ useRouter: () => router }));

/** A Supabase read: every filter returns itself; awaiting it answers the table's rows. */
function query(table: string) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "order", "limit"]) builder[method] = () => builder;
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: tables.rows[table] ?? [], error: null });
  return builder;
}

import UnmatchedTextsPage from "../page";
import UnmatchedTextActions from "../UnmatchedTextActions";

function html(node: React.ReactNode) {
  const container = document.createElement("div");
  container.innerHTML = renderToString(node);
  return container;
}

function page(search: Record<string, string> = {}) {
  return UnmatchedTextsPage({ searchParams: Promise.resolve(search) });
}

beforeEach(() => {
  tables.rows = { organizations: [{ id: "org-1", name: "Acme" }] };
  auth.requireAdminUser.mockReset();
  auth.requireAdminUser.mockResolvedValue({ supabase: { from: query } });
  router.replace.mockReset();
  router.push.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/admin/tickets/unmatched after an assignment", () => {
  it("shows the result with a link to the client's conversation", async () => {
    const view = html(await page({ assigned: "org-1", moved: "2" }));

    const status = view.querySelector("[role='status']");
    expect(status?.textContent).toContain("2 texts are now pending in Acme's conversation");
    expect(status?.textContent).toMatch(/no ticket/i);
    const link = status?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/admin/inbox/org-1");
    expect(link?.textContent).toBe("Open Acme's conversation");
  });

  it("says text, not texts, for one", async () => {
    const view = html(await page({ assigned: "org-1", moved: "1" }));

    expect(view.querySelector("[role='status']")?.textContent).toContain(
      "1 text is now pending in Acme's conversation",
    );
  });

  it("shows nothing for an unknown client", async () => {
    const view = html(await page({ assigned: "org-9", moved: "2" }));

    expect(view.querySelector("[role='status']")).toBeNull();
  });

  it("no longer says assigning opens a ticket", async () => {
    const view = html(await page());

    expect(view.textContent).not.toMatch(/open a ticket/i);
  });
});

describe("UnmatchedTextActions", () => {
  it("assigns, then shows the result on the Unmatched page", async () => {
    const fetch = vi.fn(async () => Response.json({ organizationId: "org-1", moved: 2 }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const user = userEvent.setup();
    render(<UnmatchedTextActions unmatchedTextId="u-1" clients={[{ id: "org-1", name: "Acme" }]} />);

    await user.selectOptions(screen.getByLabelText("Client"), "org-1");
    await user.type(screen.getByLabelText("Contact name"), "Bob");
    await user.click(screen.getByRole("button", { name: "Assign" }));

    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/admin/tickets/unmatched?assigned=org-1&moved=2"),
    );
    expect(router.push).not.toHaveBeenCalled();
  });
});
