import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Synthetic values only.
const PHONE = "+14785550123";
const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";

const world = vi.hoisted(() => ({
  supabaseCalls: 0,
  /** When set, every database call throws this. */
  databaseError: null as Error | null,
}));

vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => ({
    user: { id: "admin" },
    profile: { email: "kyle@example.com" },
    supabase: {},
  }),
}));
vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => {
    world.supabaseCalls += 1;
    if (world.databaseError) throw world.databaseError;
    throw new Error("database should not be reached");
  },
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => {
    throw new Error("desk should not be reached");
  },
  welcomeContactNumbers: vi.fn(),
}));

import { POST as postClient } from "@/app/api/admin/clients/route";
import { POST as postInvite } from "@/app/api/admin/clients/[organizationId]/invite/route";
import { PUT as putPhones } from "@/app/api/admin/clients/[organizationId]/phones/route";
import { POST as postWelcome } from "@/app/api/admin/clients/[organizationId]/phones/welcome/route";
import { PATCH as patchOrganization } from "@/app/api/admin/organizations/[organizationId]/route";
import { POST as postNote } from "@/app/api/admin/organizations/[organizationId]/notes/route";
import { DELETE as deleteNote } from "@/app/api/admin/organizations/[organizationId]/notes/[noteId]/route";
import { POST as postLogged } from "@/app/api/admin/tickets/logged/route";

function request(body: string) {
  return new NextRequest("http://localhost/api/admin/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });

beforeEach(() => {
  world.supabaseCalls = 0;
  world.databaseError = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("admin organization IDs: malformed is a 400, never a failed query", () => {
  it("rejects a malformed organization ID on the logged-ticket route", async () => {
    const response = await postLogged(
      request(JSON.stringify({ organizationId: "not-a-uuid", title: "Hero photo", sharedText: "Swap it" })),
    );
    expect(response.status).toBe(400);
    expect(world.supabaseCalls).toBe(0);
  });

  it("rejects malformed organization and note IDs on the other admin routes", async () => {
    const responses = [
      await postInvite(request("{}"), params({ organizationId: "nope" })),
      await patchOrganization(request(JSON.stringify({ billing_type: null })), params({ organizationId: "nope" })),
      await postNote(request(JSON.stringify({ body: "note" })), params({ organizationId: "nope" })),
      await deleteNote(request("{}"), params({ organizationId: "nope", noteId: ORG })),
      await deleteNote(request("{}"), params({ organizationId: ORG, noteId: "nope" })),
    ];
    expect(responses.map((response) => response.status)).toEqual([400, 400, 400, 400, 400]);
    expect(world.supabaseCalls).toBe(0);
  });
});

describe("POST /api/admin/clients: a malformed body is a 400", () => {
  it("rejects malformed JSON, a non-object, and non-string fields before any query", async () => {
    for (const body of ["{not json", "null", "[]", JSON.stringify({ organizationName: 42 })]) {
      const response = await postClient(request(body));
      expect(response.status).toBe(400);
    }
    expect(world.supabaseCalls).toBe(0);
  });
});

describe("admin phone routes log a summary, never the raw error message", () => {
  it("logs errorSummary for a failed save and a failed welcome resend", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
    // A provider error whose message echoes a client's number.
    world.databaseError = Object.assign(new Error(`duplicate key: phone ${PHONE}`), { code: "XX000" });

    const save = await putPhones(
      request(JSON.stringify({ contactPhones: [] })),
      params({ organizationId: ORG }),
    );
    const welcome = await postWelcome(
      request(JSON.stringify({ phone: "4785550123" })),
      params({ organizationId: ORG }),
    );

    expect(save.status).toBe(500);
    expect(welcome.status).toBe(500);
    expect(logged).toHaveLength(2);
    const text = JSON.stringify(logged);
    expect(text).not.toContain(PHONE);
    expect(text).not.toContain("duplicate key");
    expect(text).toContain("XX000");
  });
});
