// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";

const world = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  consent: {} as Record<string, string>,
  consentFails: false,
  rpc: vi.fn(),
  requireAdminUser: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireAdminUser: world.requireAdminUser }));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => ({ rpc: world.rpc }) }));
vi.mock("@/lib/crm-activity", () => ({ getOrganizationActivity: async () => [] }));
vi.mock("@/lib/bankDocuments/production", () => ({
  createProductionBankDocumentService: () => ({ listAuthorizations: async () => [] }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: world.refresh, push: vi.fn(), replace: vi.fn() }),
  notFound: () => {
    throw new Error("not found");
  },
}));
// Only the tab that holds the mobile numbers.
vi.mock("@/components/crm/WorkspaceTabs", () => ({
  default: ({ sections }: { sections: Array<{ id: string; content: ReactNode }> }) => (
    <div>{sections.find((section) => section.id === "details")?.content}</div>
  ),
}));

import AdminClientDetailPage from "../page";
import CreateClientForm from "@/components/crm/CreateClientForm";

/** The signed-in admin's connection: reads tables, and has no consent RPC. */
function query(table: string) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "order", "limit", "maybeSingle"]) builder[method] = () => builder;
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: world.rows[table] ?? [], error: null, count: 0 });
  return builder;
}

async function openRecord() {
  const load = () =>
    AdminClientDetailPage({
      params: Promise.resolve({ organizationId: ORG }),
      searchParams: Promise.resolve({ tab: "details" }),
    });
  const view = render(await load());
  return { reload: async () => view.rerender(await load()) };
}

function row(name: string) {
  return within(screen.getByText(new RegExp(`^${name} ·`)).closest("li") as HTMLElement);
}

function phone(contact_name: string, phone_e164: string) {
  return { contact_name, phone_e164, texting_enabled: true };
}

beforeEach(() => {
  world.rows = {
    organizations: { id: ORG, name: "Acme", created_at: "2026-12-01T12:00:00.000Z" },
    organization_notion_links: null,
    contact_phone_numbers: [phone("Jane", "+14785550101"), phone("Bob", "+14785550102"), phone("Ann", "+14785550103")],
  };
  world.consent = { "+14785550101": "opted_in", "+14785550102": "no_consent", "+14785550103": "opted_out" };
  world.consentFails = false;
  world.refresh.mockReset();
  world.requireAdminUser.mockReset();
  world.requireAdminUser.mockResolvedValue({ supabase: { from: query } });
  world.rpc.mockReset();
  world.rpc.mockImplementation(async (name: string, args: { p_phone_e164: string }) =>
    world.consentFails || name !== "sms_consent_status"
      ? { data: null, error: { code: "PGRST202", message: `failed for ${args.p_phone_e164}` } }
      : { data: world.consent[args.p_phone_e164], error: null },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SMS consent on the admin client record", () => {
  it("shows each saved number's status, read with the service role", async () => {
    await openRecord();

    expect(row("Jane").getByText("Opted in")).toBeInTheDocument();
    expect(row("Bob").getByText("No consent recorded")).toBeInTheDocument();
    expect(row("Ann").getByText("Opted out")).toBeInTheDocument();
  });

  it("explains how a client without consent can opt in", async () => {
    await openRecord();

    expect(row("Bob").getByText(/\/sms/)).toHaveTextContent(/text START to \(478\) 777-5799/);
    expect(row("Jane").queryByText(/START/)).toBeNull();
    expect(row("Ann").getByText(/START/)).toBeInTheDocument();
  });

  it("keeps the welcome control usable and refreshes the status after using it", async () => {
    const fetchMock = vi.fn(async () => Response.json({ status: "sent", message: "Welcome text sent." }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const { reload } = await openRecord();

    world.consent["+14785550102"] = "opted_in";
    await user.click(row("Bob").getByRole("button", { name: "Resend welcome text" }));

    expect(await screen.findByText(/Welcome text sent\./)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/admin/clients/${ORG}/phones/welcome`,
      expect.objectContaining({ body: JSON.stringify({ phone: "+14785550102" }) }),
    );
    expect(world.refresh).toHaveBeenCalled();
    await reload();
    expect(row("Bob").getByText("Opted in")).toBeInTheDocument();
  });

  it("shows a newly saved number's status once the record refreshes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ contactPhones: [{ contactName: "Cy", phoneE164: "+14785550104", textingEnabled: true }] }),
      ),
    );
    const user = userEvent.setup();
    const { reload } = await openRecord();

    await user.click(screen.getByRole("button", { name: "Save mobile numbers" }));
    expect(await screen.findByText(/Mobile numbers saved/)).toHaveTextContent(/SMS consent/);
    expect(row("Cy").queryByText("No consent recorded")).toBeNull();

    world.rows.contact_phone_numbers = [phone("Cy", "+14785550104")];
    world.consent["+14785550104"] = "opted_in";
    await reload();
    expect(row("Cy").getByText("Opted in")).toBeInTheDocument();
  });

  it("still opens, and says so, when consent can't be loaded", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
    world.consentFails = true;
    await openRecord();

    expect(row("Jane").getByText("SMS consent unavailable")).toBeInTheDocument();
    expect(row("Jane").getByRole("button", { name: "Resend welcome text" })).toBeEnabled();
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain("4785550101");
  });

  it("reads no consent for someone who isn't an admin", async () => {
    world.requireAdminUser.mockRejectedValue(new Error("redirect"));
    await expect(openRecord()).rejects.toThrow("redirect");
    expect(world.rpc).not.toHaveBeenCalled();
  });
});

describe("SMS consent at client creation", () => {
  it("tells Kyle no welcome text goes out without consent", () => {
    render(<CreateClientForm />);

    const note = screen.getByText(/welcome text/);
    expect(note).toHaveTextContent(/SMS consent/);
    expect(note).toHaveTextContent(/\/sms/);
    expect(note).toHaveTextContent(/START/);
  });
});
