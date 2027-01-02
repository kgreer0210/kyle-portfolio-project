import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: vi.fn() }));

import { createAdminSupabaseClient } from "@/lib/supabase";
import { listClientContactEmails } from "@/lib/crm-notifications";
import { SafeOperationError } from "@/lib/safeError";

function mockDatabase(failing: string | null) {
  vi.mocked(createAdminSupabaseClient).mockReturnValue({
    from: (table: string) => {
      const result =
        table === failing
          ? { data: null, error: { code: "XX000", message: "row for jane@acme.com" } }
          : { data: table === "organization_members" ? [] : null, error: null };
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => result,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
      };
      return chain;
    },
  } as never);
}

afterEach(() => vi.restoreAllMocks());

describe("client email recipient lookup", () => {
  it.each(["organization_members", "organizations"])("throws a content-free error when reading %s fails", async (table) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockDatabase(table);
    const error = await listClientContactEmails("org-1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SafeOperationError);
    expect(error).toMatchObject({ code: "XX000" });
    expect(String(error)).not.toContain("jane@acme.com");
  });

  it("still answers with nobody when the client has no recipients", async () => {
    mockDatabase(null);
    expect(await listClientContactEmails("org-1")).toEqual({ portalMembers: [], directContacts: [] });
  });
});
