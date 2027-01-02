import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmProfile, ProfileStatus } from "@/types/crm";

const mocks = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => mocks.client }));

import { listClientContactEmails } from "@/lib/crm-notifications";

const ORG_ID = "22222222-2222-4222-8222-222222222222";

let members: Pick<CrmProfile, "email" | "status">[];
let primaryContactEmail: string | null;
let failMemberReads: boolean;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function fakePostgrest(input: RequestInfo | URL) {
  const url = new URL(String(input));
  if (url.pathname.endsWith("/organization_members")) {
    expect(url.searchParams.get("organization_id")).toBe(`eq.${ORG_ID}`);
    if (failMemberReads) {
      return json(
        { code: "57014", details: null, hint: null, message: "canceling statement due to statement timeout" },
        500,
      );
    }
    return json(members.map((profiles) => ({ profiles })));
  }
  if (url.pathname.endsWith("/organizations")) {
    return json([{ primary_contact_email: primaryContactEmail }]);
  }
  throw new Error(`Unexpected ${url.pathname}`);
}

const member = (email: string, status: ProfileStatus) => ({ email, status });

beforeEach(() => {
  members = [];
  primaryContactEmail = null;
  failMemberReads = false;
  const client: SupabaseClient = createClient("http://supabase.test", "test-key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fakePostgrest },
  });
  mocks.client = client;
});

describe("client emails and disabled members", () => {
  it("leaves out disabled members and keeps invited and active ones", async () => {
    members = [
      member("jane@acme.com", "active"),
      member("new@acme.com", "invited"),
      member("former@acme.com", "disabled"),
    ];
    primaryContactEmail = "owner@acme.com";

    await expect(listClientContactEmails(ORG_ID)).resolves.toEqual({
      portalMembers: ["jane@acme.com", "new@acme.com"],
      directContacts: ["owner@acme.com"],
    });
  });

  it.each(["former@acme.com", " Former@Acme.com "])(
    "leaves out a disabled member who is also the primary contact (%s)",
    async (primary) => {
      members = [member("jane@acme.com", "active"), member("former@acme.com", "disabled")];
      primaryContactEmail = primary;

      await expect(listClientContactEmails(ORG_ID)).resolves.toEqual({
        portalMembers: ["jane@acme.com"],
        directContacts: [],
      });
    },
  );

  it("emails no one when the only member and primary contact is disabled", async () => {
    members = [member("former@acme.com", "disabled")];
    primaryContactEmail = "former@acme.com";

    await expect(listClientContactEmails(ORG_ID)).resolves.toEqual({
      portalMembers: [],
      directContacts: [],
    });
  });

  it("fails instead of emailing the primary contact when members can't be read", async () => {
    primaryContactEmail = "former@acme.com";
    failMemberReads = true;

    await expect(listClientContactEmails(ORG_ID)).rejects.toThrow();
  });
});
