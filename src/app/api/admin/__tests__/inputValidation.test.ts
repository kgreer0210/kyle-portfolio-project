import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const reached = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => ({ user: { id: "admin" }, supabase: {} }),
}));
vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => {
    reached.calls.push("supabase");
    throw new Error("database should not be reached");
  },
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => {
    reached.calls.push("desk");
    throw new Error("desk should not be reached");
  },
  welcomeContactNumbers: vi.fn(),
}));
vi.mock("@/lib/loggedTicketClients", () => ({
  listQuickAddClients: async () => {
    reached.calls.push("clients");
    return [];
  },
}));

import { PUT as putPhones } from "@/app/api/admin/clients/[organizationId]/phones/route";
import { POST as postWelcome } from "@/app/api/admin/clients/[organizationId]/phones/welcome/route";
import { PUT as putNotion } from "@/app/api/admin/clients/[organizationId]/notion/route";
import { PATCH as patchStatus } from "@/app/api/admin/tickets/[ticketId]/status/route";
import { POST as postIgnore } from "@/app/api/admin/unmatched-texts/[unmatchedTextId]/ignore/route";
import { POST as postAssign } from "@/app/api/admin/unmatched-texts/[unmatchedTextId]/assign/route";
import { POST as postSuggest } from "@/app/api/admin/tickets/logged/suggest/route";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const TEXT = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";

function request(body: string) {
  return new NextRequest("http://localhost/api/admin/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });

async function expectRejected(response: Response, status = 400) {
  expect(response.status).toBe(status);
  expect(reached.calls).toEqual([]);
  reached.calls.length = 0;
}

describe("admin routes reject malformed input before touching data", () => {
  beforeEach(() => {
    reached.calls.length = 0;
  });

  it("rejects a JSON null body", async () => {
    await expectRejected(await putPhones(request("null"), params({ organizationId: ORG })));
    await expectRejected(await postWelcome(request("null"), params({ organizationId: ORG })));
    await expectRejected(await putNotion(request("null"), params({ organizationId: ORG })));
    await expectRejected(await patchStatus(request("null"), params({ ticketId: ORG })));
    await expectRejected(await postAssign(request("null"), params({ unmatchedTextId: TEXT })));
    await expectRejected(await postSuggest(request("null")));
  });

  it("rejects malformed route and body IDs", async () => {
    const phones = JSON.stringify({ contactPhones: [] });
    await expectRejected(await putPhones(request(phones), params({ organizationId: "nope" })));
    await expectRejected(
      await postWelcome(request(JSON.stringify({ phone: "4785550100" })), params({ organizationId: "nope" })),
    );
    await expectRejected(
      await putNotion(request(JSON.stringify({ notionClientUrl: "" })), params({ organizationId: "nope" })),
    );
    await expectRejected(await postIgnore(request("{}"), params({ unmatchedTextId: "nope" })));
    await expectRejected(
      await postAssign(
        request(JSON.stringify({ organizationId: "nope", contactName: "Ann" })),
        params({ unmatchedTextId: TEXT }),
      ),
    );
    await expectRejected(
      await postAssign(
        request(JSON.stringify({ organizationId: ORG, contactName: "Ann" })),
        params({ unmatchedTextId: "nope" }),
      ),
    );
  });

  it("answers a malformed ticket ID like a missing Ticket: 404", async () => {
    const response = await patchStatus(
      request(JSON.stringify({ status: "done" })),
      params({ ticketId: "nope" }),
    );
    expect(await response.clone().json()).toMatchObject({ error: "Ticket not found." });
    await expectRejected(response, 404);
  });

  it("keeps the suggestion text limits", async () => {
    await expectRejected(await postSuggest(request(JSON.stringify({ text: "   " }))));
    await expectRejected(await postSuggest(request(JSON.stringify({ text: "x".repeat(5001) }))));
  });
});
