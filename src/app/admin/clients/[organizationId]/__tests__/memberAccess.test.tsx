// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CrmProfile } from "@/types/crm";

const world = vi.hoisted(() => ({
  requireAdminUser: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireAdminUser: world.requireAdminUser }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: world.refresh }),
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/crm-activity", () => ({ getOrganizationActivity: async () => [] }));
vi.mock("@/lib/bankDocuments/production", () => ({
  createProductionBankDocumentService: () => ({ listAuthorizations: async () => [] }),
}));

import AdminClientDetailPage from "../page";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ADMIN = "a1111111-1111-4111-8111-111111111111";
const MEMBER = "c1111111-1111-4111-8111-111111111111";

const admin: CrmProfile = { id: ADMIN, email: "kyle@example.com", full_name: "Kyle", role: "admin", status: "active" };
const member: CrmProfile = { id: MEMBER, email: "jane@example.com", full_name: "Jane Doe", role: "client", status: "active" };

let people: CrmProfile[];
const fetchMock = vi.fn<typeof fetch>();

/** Only the columns the page asks for come back. */
function memberRows(select: string) {
  const inner = /profiles\(([^)]*)\)/.exec(select)?.[1].split(",").map((name) => name.trim()) ?? [];
  return people.map((person) => ({
    role: "owner",
    ...(select.includes("user_id") ? { user_id: person.id } : {}),
    profiles: Object.fromEntries(Object.entries(person).filter(([key]) => inner.includes(key))),
  }));
}

function query(table: string) {
  let select = "";
  const builder: Record<string, unknown> = {};
  builder.select = (columns: string) => {
    select = columns;
    return builder;
  };
  for (const method of ["eq", "in", "order", "limit"]) builder[method] = () => builder;
  builder.maybeSingle = async () => ({
    data:
      table === "organizations"
        ? { id: ORG, name: "Acme", client_kind: "new", created_at: "2026-10-01T12:00:00Z" }
        : null,
    error: null,
  });
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: table === "organization_members" ? memberRows(select) : [], count: 0, error: null });
  return builder;
}

async function renderPage() {
  render(
    await AdminClientDetailPage({
      params: Promise.resolve({ organizationId: ORG }),
      searchParams: Promise.resolve({}),
    }),
  );
}

beforeEach(() => {
  people = [member];
  world.requireAdminUser.mockResolvedValue({ supabase: { from: query }, user: { id: ADMIN }, profile: admin });
  fetchMock.mockImplementation(async () => Response.json({ status: "disabled" }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  world.refresh.mockReset();
});

function expectSent(action: string) {
  expect(fetchMock).toHaveBeenCalledOnce();
  const [path, init] = fetchMock.mock.calls[0];
  expect(path).toBe(`/api/admin/clients/${ORG}/members/${MEMBER}`);
  expect(init?.method).toBe("PATCH");
  expect(JSON.parse(String(init?.body))).toEqual({ action });
}

describe("portal access on the client record", () => {
  it("revokes a member's access only after confirmation", async () => {
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("Jane Doe");

    await user.click(within(dialog).getByRole("button", { name: "Confirm revoke" }));

    expectSent("revoke");
    await waitFor(() => expect(world.refresh).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("leaves access alone when the confirmation is cancelled", async () => {
    people = [{ ...member, status: "invited" }];
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Revoke access" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("restores a disabled member's access", async () => {
    people = [{ ...member, status: "disabled" }];
    fetchMock.mockImplementation(async () => Response.json({ status: "active" }));
    const user = userEvent.setup();
    await renderPage();

    expect(screen.queryByRole("button", { name: "Revoke access" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore access" }));

    expectSent("restore");
    await waitFor(() => expect(world.refresh).toHaveBeenCalledOnce());
  });

  it("shows the server's refusal", async () => {
    people = [{ ...member, status: "disabled" }];
    fetchMock.mockImplementation(async () =>
      Response.json({ error: "Unable to change portal access." }, { status: 500 }),
    );
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Restore access" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to change portal access.");
  });

  it("offers no control for admins or oneself", async () => {
    people = [
      admin,
      { ...admin, id: "a2222222-2222-4222-8222-222222222222", email: "other@example.com", status: "disabled" },
    ];
    await renderPage();

    expect(screen.getByText("other@example.com")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /access/i })).not.toBeInTheDocument();
  });
});
