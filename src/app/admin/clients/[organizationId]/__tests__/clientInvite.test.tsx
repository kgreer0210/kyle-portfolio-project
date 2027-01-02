// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
const member: CrmProfile = {
  id: "c1111111-1111-4111-8111-111111111111",
  email: "jane@example.com",
  full_name: "Jane Doe",
  role: "client",
  status: "invited",
};

let people: CrmProfile[];
const fetchMock = vi.fn<typeof fetch>();

function query(table: string) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "order", "limit"]) builder[method] = () => builder;
  builder.maybeSingle = async () => ({
    data:
      table === "organizations"
        ? {
            id: ORG,
            name: "Acme",
            client_kind: "new",
            primary_contact_name: "Jane Doe",
            primary_contact_email: "Jane@example.com",
            created_at: "2026-10-01T12:00:00Z",
          }
        : null,
    error: null,
  });
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({
      data:
        table === "organization_members"
          ? people.map((person) => ({ user_id: person.id, role: "owner", profiles: person }))
          : [],
      count: 0,
      error: null,
    });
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
  people = [];
  world.requireAdminUser.mockResolvedValue({
    supabase: { from: query },
    user: { id: ADMIN },
    profile: { id: ADMIN, role: "admin", status: "active" },
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  world.refresh.mockReset();
});

describe("portal invite on the client record", () => {
  it("confirms a sent invite", async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: true, method: "invite" }));
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Send portal invite" }));

    expect(await screen.findByText("Portal invite sent.")).toBeInTheDocument();
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/admin/clients/${ORG}/invite`);
  });

  it("shows a failed send, refreshes the members and allows a retry", async () => {
    const failure = "The portal access email couldn't be sent. Please try again.";
    fetchMock.mockImplementationOnce(async () => Response.json({ error: failure }, { status: 502 }));
    fetchMock.mockImplementationOnce(async () => Response.json({ ok: true, method: "magiclink" }));
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Send portal invite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(failure);
    expect(screen.queryByText(/invite sent/i)).not.toBeInTheDocument();
    await waitFor(() => expect(world.refresh).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "Send portal invite" }));
    expect(await screen.findByText("Portal invite sent.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a readable error when the server answers without JSON", async () => {
    fetchMock.mockImplementation(async () => new Response("Bad gateway", { status: 502 }));
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Send portal invite" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to send the portal invite.");
  });

  it("points to Restore access when the contact's access is revoked", async () => {
    people = [{ ...member, status: "disabled" }];
    await renderPage();

    expect(screen.queryByRole("button", { name: /portal invite/i })).not.toBeInTheDocument();
    expect(screen.getByText(/use "Restore access"/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore access" })).toBeInTheDocument();
  });

  it("still offers an invite when only someone else's access is revoked", async () => {
    people = [{ ...member, email: "other@example.com", status: "disabled" }];
    await renderPage();

    expect(screen.getByRole("button", { name: /portal invite/i })).toBeInTheDocument();
  });

  it("offers to resend an unaccepted invite", async () => {
    people = [member];
    await renderPage();

    expect(screen.getByRole("button", { name: "Resend portal invite" })).toBeInTheDocument();
  });
});
