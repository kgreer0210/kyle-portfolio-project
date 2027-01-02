// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";

const world = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  errors: {} as Record<string, { code: string }>,
  selected: {} as Record<string, string>,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/lib/crm-activity", () => ({ getOrganizationActivity: async () => [] }));
vi.mock("@/lib/bankDocuments/production", () => ({
  createProductionBankDocumentService: () => ({ listAuthorizations: async () => [] }),
}));

/** A Supabase read: every filter returns itself; awaiting it answers the table's rows. */
function query(table: string) {
  const answer = () => ({ data: world.rows[table] ?? [], error: world.errors[table] ?? null, count: 0 });
  const builder: Record<string, unknown> = {};
  for (const method of ["eq", "in", "order", "limit"]) builder[method] = () => builder;
  builder.select = (columns: string) => {
    world.selected[table] = columns;
    return builder;
  };
  builder.maybeSingle = async () => ({ ...answer(), data: world.rows[table] ?? null });
  builder.then = (resolve: (value: unknown) => unknown) => resolve(answer());
  return builder;
}

vi.mock("@/lib/auth", () => ({
  requireAdminUser: async () => ({ supabase: { from: query } }),
}));

import AdminClientDetailPage from "../page";

async function page(tab: string) {
  const container = document.createElement("div");
  container.innerHTML = renderToString(
    await AdminClientDetailPage({
      params: Promise.resolve({ organizationId: ORG }),
      searchParams: Promise.resolve({ tab }),
    }),
  );
  return container;
}

beforeEach(() => {
  world.errors = {};
  world.selected = {};
  world.rows = {
    organizations: {
      id: ORG,
      name: "Acme",
      client_kind: "new",
      billing_type: null,
      primary_contact_name: "Jane Doe",
      primary_contact_email: "jane@example.test",
      website_url: null,
      created_at: "2026-05-01T10:00:00Z",
    },
    organization_notes: [
      { id: "note-1", body: "Pays late; ask for a deposit.", created_at: "2026-05-01T10:00:00Z", profiles: null },
    ],
  };
});

describe("client notes on the admin client page", () => {
  it("shows private notes with a way to add and delete them", async () => {
    const view = await page("notes");
    const panel = view.querySelector("[role='tabpanel']:not([hidden])");

    expect(panel?.textContent).toContain("Pays late; ask for a deposit.");
    const buttons = [...(panel?.querySelectorAll("button") ?? [])].map((b) => b.textContent);
    expect(buttons).toEqual(expect.arrayContaining(["Save note", "Delete"]));
  });

  it("no longer reads or shows the retired organizations.notes column", async () => {
    const view = await page("details");

    expect(world.selected.organizations).toContain("website_url");
    expect(world.selected.organizations).not.toMatch(/\bnotes\b|\*/);
    expect(view.textContent).not.toContain("General notes");
    expect(view.textContent).toContain("Jane Doe");
  });

  it("fails loudly when notes can't be loaded", async () => {
    world.errors.organization_notes = { code: "XX000" };

    await expect(page("notes")).rejects.toThrow("load client notes failed");
  });
});
