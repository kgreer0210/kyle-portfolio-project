import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  role: "client" as "client" | "admin",
  membership: { organization_id: "org-1" } as { organization_id: string } | null,
  tickets: new Map<string, { id: string; organizationId: string }>(),
  replies: [] as string[],
  result: { status: "posted", messageId: "m1", attachmentsFailed: false } as Record<string, unknown>,
}));

vi.mock("@/lib/api-auth", () => ({
  getApiAuthContext: async () => ({
    user: { id: "user-1" },
    profile: { email: "jane@acme.com", role: world.role },
    supabase: {},
  }),
}));
vi.mock("@/lib/auth", () => ({
  getPrimaryOrganizationMembership: async () => world.membership,
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    getTicket: async (id: string) => world.tickets.get(id) ?? null,
    recordClientReply: async ({ ticketId }: { ticketId: string }) => {
      world.replies.push(ticketId);
      return world.result;
    },
    recordKyleReply: async ({ ticketId }: { ticketId: string }) => {
      world.replies.push(ticketId);
      return world.result;
    },
  }),
}));

import { POST } from "@/app/api/crm/tickets/[ticketId]/messages/route";

const OWN = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const OTHER = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";
const MISSING = "11111111-2222-4333-8444-555555555555";

function reply(ticketId: string, visibility?: string) {
  const form = new FormData();
  form.set("body", "Any update?");
  if (visibility !== undefined) form.set("visibility", visibility);
  return POST(
    new NextRequest(`http://localhost/api/crm/tickets/${ticketId}/messages`, { method: "POST", body: form }),
    { params: Promise.resolve({ ticketId }) },
  );
}

describe("portal ticket replies", () => {
  beforeEach(() => {
    world.role = "client";
    world.membership = { organization_id: "org-1" };
    world.replies.length = 0;
    world.result = { status: "posted", messageId: "m1", attachmentsFailed: false };
    world.tickets.clear();
    world.tickets.set(OWN, { id: OWN, organizationId: "org-1" });
    world.tickets.set(OTHER, { id: OTHER, organizationId: "org-2" });
  });

  it("posts a client's reply on their own organization's Ticket", async () => {
    const response = await reply(OWN);
    expect(response.status).toBe(201);
    expect(world.replies).toEqual([OWN]);
  });

  it("answers the same 404 for another organization's Ticket and a missing one", async () => {
    const other = await reply(OTHER);
    const missing = await reply(MISSING);
    const malformed = await reply("not-a-uuid");

    for (const response of [other, missing, malformed]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Ticket not found." });
    }
    expect(world.replies).toEqual([]);
  });

  it("answers 404 to a client with no organization", async () => {
    world.membership = null;
    expect((await reply(OWN)).status).toBe(404);
    expect(world.replies).toEqual([]);
  });

  it("refuses an unknown visibility instead of posting it as public", async () => {
    world.role = "admin";
    world.membership = null;
    for (const value of ["Internal", "private", "internal "]) {
      const response = await reply(OWN, value);
      expect(response.status).toBe(400);
    }
    expect(world.replies).toEqual([]);
    expect((await reply(OWN, "internal")).status).toBe(201);
    expect((await reply(OWN, "public")).status).toBe(201);
  });

  it("defaults to public only when the field is missing, never when it is blank", async () => {
    world.role = "admin";
    world.membership = null;
    for (const value of ["", " "]) {
      expect((await reply(OWN, value)).status).toBe(400);
    }
    expect(world.replies).toEqual([]);
    // A file in the field isn't a visibility either.
    const form = new FormData();
    form.set("body", "Any update?");
    form.set("visibility", new File(["public"], "v.txt"));
    const fileResponse = await POST(
      new NextRequest(`http://localhost/api/crm/tickets/${OWN}/messages`, { method: "POST", body: form }),
      { params: Promise.resolve({ ticketId: OWN }) },
    );
    expect(fileResponse.status).toBe(400);
    expect(world.replies).toEqual([]);
    expect((await reply(OWN)).status).toBe(201);
  });

  it("lets Kyle reply on any Ticket", async () => {
    world.role = "admin";
    world.membership = null;
    expect((await reply(OTHER)).status).toBe(201);
  });

  it("says the reply was sent when only its attachments failed", async () => {
    world.result = { status: "posted", messageId: "m1", attachmentsFailed: true };
    const response = await reply(OWN);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, attachmentError: expect.stringMatching(/reply was sent/) });
  });

  it("refuses attachments the desk rejected before saving anything", async () => {
    world.result = { status: "invalid_attachments", error: "You can attach up to 5 files." };
    const response = await reply(OWN);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "You can attach up to 5 files." });
  });
});
