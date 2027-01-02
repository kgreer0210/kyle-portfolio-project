import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  role: "admin" as "admin" | "client" | "none",
  result: "sent",
  calls: [] as unknown[],
}));

vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => {
    if (state.role === "none") throw new Error("UNAUTHORIZED");
    if (state.role !== "admin") throw new Error("FORBIDDEN");
    return { user: { id: "admin-1" }, profile: { role: "admin", email: "kyle@example.test" }, supabase: {} };
  },
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    retryReplyDelivery: async (input: unknown) => {
      state.calls.push(input);
      if (state.result === "throw") throw new Error("jane@acme.com");
      return { status: state.result };
    },
  }),
}));

import { POST } from "@/app/api/admin/tickets/[ticketId]/retry-delivery/route";

const TICKET = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const MESSAGE = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";

function post(body: unknown = { messageId: MESSAGE }, ticketId = TICKET) {
  return POST(
    new NextRequest("http://example.test/api/admin/tickets/x/retry-delivery", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ ticketId }) },
  );
}

beforeEach(() => {
  state.role = "admin";
  state.result = "sent";
  state.calls = [];
});

describe("POST /api/admin/tickets/[ticketId]/retry-delivery", () => {
  it("is for admins only", async () => {
    state.role = "none";
    expect((await post()).status).toBe(401);
    state.role = "client";
    expect((await post()).status).toBe(403);
    expect(state.calls).toEqual([]);
  });

  it("refuses malformed IDs before calling the desk", async () => {
    expect((await post({ messageId: "nope" })).status).toBe(400);
    expect((await post(null)).status).toBe(400);
    expect((await post(undefined, "nope")).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("hands the retry to the desk", async () => {
    expect((await post()).status).toBe(200);
    expect(state.calls).toEqual([
      { ticketId: TICKET, messageId: MESSAGE, author: { id: "admin-1", email: "kyle@example.test" } },
    ]);
  });

  it.each([
    ["failed", 422],
    ["no_recipients", 422],
    ["in_flight", 409],
    ["not_retryable", 409],
    ["not_found", 404],
    ["throw", 500],
  ])("answers %s with %i and a reason", async (result, status) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    state.result = result;
    const response = await post();
    expect(response.status).toBe(status);
    const { error } = await response.json();
    expect(error).toBeTruthy();
    expect(error + JSON.stringify(logged.mock.calls)).not.toContain("jane@acme.com");
    logged.mockRestore();
  });
});
