import { beforeEach, describe, expect, it, vi } from "vitest";

// The admin held-text routes (#181) only authenticate an admin, validate the
// id and call the desk; the desk's answer decides the response.
const world = vi.hoisted(() => ({
  role: "admin" as "admin" | "client" | "anonymous",
  deskCalls: [] as Array<{ action: string; input: unknown }>,
  result: null as Record<string, unknown> | null,
  scheduled: [] as Array<() => unknown>,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    world.scheduled.push(task);
  },
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => {
    if (world.role === "anonymous") throw new Error("UNAUTHORIZED");
    if (world.role !== "admin") throw new Error("FORBIDDEN");
    return { user: { id: "admin-1" }, profile: { email: "kyle@example.com", role: "admin" } };
  },
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    approveHeldText: async (input: unknown) => {
      world.deskCalls.push({ action: "approve", input });
      return world.result;
    },
    ignoreHeldText: async (input: unknown) => {
      world.deskCalls.push({ action: "ignore", input });
      return world.result;
    },
  }),
}));

import { POST as postApprove } from "@/app/api/admin/held-texts/[heldConversationId]/approve/route";
import { POST as postIgnore } from "@/app/api/admin/held-texts/[heldConversationId]/ignore/route";

const HELD = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";
const request = () => new Request("http://localhost/api/admin/held-texts/x", { method: "POST" });
const params = (heldConversationId: string) => ({ params: Promise.resolve({ heldConversationId }) });

beforeEach(() => {
  world.role = "admin";
  world.deskCalls.length = 0;
  world.scheduled.length = 0;
  world.result = null;
});

describe("admin held-text routes: who may call them", () => {
  for (const [role, status] of [
    ["client", 403],
    ["anonymous", 401],
  ] as const) {
    it(`refuse a ${role} (${status}) without reaching the desk`, async () => {
      world.role = role;
      expect((await postApprove(request(), params(HELD))).status).toBe(status);
      expect((await postIgnore(request(), params(HELD))).status).toBe(status);
      expect(world.deskCalls).toEqual([]);
    });
  }

  it("refuse a malformed id without reaching the desk", async () => {
    expect((await postApprove(request(), params("nope"))).status).toBe(400);
    expect((await postIgnore(request(), params("nope"))).status).toBe(400);
    expect(world.deskCalls).toEqual([]);
  });
});

describe("POST /api/admin/held-texts/[id]/approve", () => {
  it("approves as the signed-in admin and runs the follow-up after the response", async () => {
    const followUp = async () => {};
    world.result = { status: "approved", ticket: { id: "ticket-1" }, followUp };

    const response = await postApprove(request(), params(HELD));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ticketId: "ticket-1" });
    expect(world.deskCalls).toEqual([
      {
        action: "approve",
        input: { heldConversationId: HELD, admin: { id: "admin-1", email: "kyle@example.com" } },
      },
    ]);
    expect(world.scheduled).toEqual([followUp]);
  });

  it("answers an already approved conversation with a conflict and resumes its follow-up", async () => {
    const followUp = async () => {};
    world.result = { status: "already_approved", ticket: { id: "ticket-1" }, followUp };

    const response = await postApprove(request(), params(HELD));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "That held text was already approved.",
      ticketId: "ticket-1",
    });
    expect(world.scheduled).toEqual([followUp]);
  });

  it("answers an answered or ignored conversation with a conflict", async () => {
    world.result = { status: "already_settled", state: "ignored" };

    const response = await postApprove(request(), params(HELD));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "That held text was already ignored." });
  });

  it("answers a missing conversation with a 404", async () => {
    world.result = { status: "not_found" };
    expect((await postApprove(request(), params(HELD))).status).toBe(404);
  });
});

describe("POST /api/admin/held-texts/[id]/ignore", () => {
  it("ignores as the signed-in admin", async () => {
    world.result = { status: "ignored" };

    const response = await postIgnore(request(), params(HELD));

    expect(response.status).toBe(200);
    expect(world.deskCalls).toEqual([{ action: "ignore", input: { heldConversationId: HELD, settledBy: "admin-1" } }]);
  });

  it("answers an approved or answered conversation with a conflict", async () => {
    world.result = { status: "already_settled", state: "answered" };

    const response = await postIgnore(request(), params(HELD));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "That held text was already answered." });
  });

  it("answers a missing conversation with a 404", async () => {
    world.result = { status: "not_found" };
    expect((await postIgnore(request(), params(HELD))).status).toBe(404);
  });
});
