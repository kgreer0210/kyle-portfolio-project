import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketChannel } from "@/types/crm";

const service = vi.hoisted(() => ({
  tables: [] as string[],
  texted: false,
  optedOut: false,
  members: [] as Array<{ email: string; status: string }>,
  primary: null as string | null,
  failing: false,
}));

function client(rows: Record<string, unknown[]>, isService = false) {
  return {
    rpc: async () => ({ data: service.optedOut, error: null }),
    from(table: string) {
      if (isService) service.tables.push(table);
      const data = rows[table] ?? [];
      const error = isService && service.failing && table === "organization_members"
        ? { code: "XX000", message: "row for owner@acme.com" }
        : null;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => ({ data: data[0] ?? null, error }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: error ? null : data, error }).then(resolve),
      };
      return builder;
    },
  };
}

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () =>
    client(
      {
        inbound_texts: service.texted ? [{ from_number: "+14785551234" }] : [],
        organization_members: service.members.map((profiles) => ({ profiles })),
        organizations: [{ primary_contact_email: service.primary }],
      },
      true,
    ),
}));

import { loadTicketChat } from "@/lib/ticketChatData";

async function load(channel: TicketChannel = "portal", audience: "admin" | "client" = "admin") {
  const db = client({ contact_phone_numbers: [{ organization_id: "org-1", texting_enabled: true }] });
  const chat = await loadTicketChat(
    db as unknown as SupabaseClient,
    { id: "t-1", organization_id: "org-1", channel, description: "Broken", created_at: "2027-01-02T10:00:00.000Z", created_by: null },
    { audience, now: new Date("2027-01-02T12:00:00.000Z") },
  );
  return chat.destination;
}

const member = { email: "jane@acme.com", status: "active" };

beforeEach(() => {
  Object.assign(service, { tables: [], texted: false, optedOut: false, members: [member], primary: "owner@acme.com", failing: false });
});
afterEach(() => vi.restoreAllMocks());

describe("attachment warning for an emailed reply", () => {
  it("warns that the client can't open files when nobody has portal access", async () => {
    service.members = [];
    const destination = await load();
    expect(destination?.attachmentWarning).toMatch(/email only names.*client has no portal access/i);
    expect(JSON.stringify(destination)).not.toContain("@");
  });

  it("warns that some contacts can't open them when only some have portal access", async () => {
    service.members = [member, { email: "former@acme.com", status: "disabled" }];
    service.primary = member.email;
    expect((await load())?.attachmentWarning).toMatch(/email only names.*some of this client's contacts/i);
  });

  it("doesn't warn when every recipient has portal access", async () => {
    service.primary = "Jane@acme.com";
    const destination = await load();
    expect(destination?.sendLabel).toBe("Email client");
    expect(destination?.attachmentWarning).toBeUndefined();
  });

  it("loads the page without a warning when the lookup fails", async () => {
    service.failing = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await load()).toEqual({ label: "Reply to client", sendLabel: "Email client", notice: null });
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain("owner@acme.com");
  });
});

describe("attachment warning for a texted reply", () => {
  beforeEach(() => {
    service.texted = true;
  });

  it.each(["text", "portal", "email"] as const)("warns on a %s Ticket the client texted into", async (channel) => {
    service.members = [];
    const destination = await load(channel);
    expect(destination?.label).toBe("Text client");
    expect(destination?.attachmentWarning).toMatch(/texts don't include or mention.*no portal access/i);
  });

  it("says files wait in the portal when someone has access", async () => {
    expect((await load())?.attachmentWarning).toMatch(/texts don't include or mention.*only in the portal/i);
  });

  it("still warns when the lookup fails", async () => {
    service.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await load())?.attachmentWarning).toMatch(/texts don't include or mention/i);
  });

  it("follows the email destination when the number opted out", async () => {
    service.optedOut = true;
    expect((await load())?.attachmentWarning).toMatch(/email only names/i);
    service.primary = member.email;
    expect((await load())?.attachmentWarning).toBeUndefined();
  });
});

it("gives a Logged ticket and the client view no warning and skips the lookup", async () => {
  service.texted = true;
  expect((await load("logged"))?.attachmentWarning).toBeUndefined();
  expect(await load("portal", "client")).toBeNull();
  expect(service.tables).not.toContain("organization_members");
});
