import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ role: "admin" as "admin" | "client" | "none" }));
const desk = vi.hoisted(() => ({
  calls: [] as Array<{ entry: string; input: unknown }>,
  replyResult: { status: "sent" } as unknown,
}));

vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => {
    if (auth.role === "none") throw new Error("UNAUTHORIZED");
    if (auth.role !== "admin") throw new Error("FORBIDDEN");
    return { user: { id: "admin-1" }, profile: { role: "admin", email: "kyle@example.test" }, supabase: {} };
  },
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    replyInConversation: async (input: unknown) => {
      desk.calls.push({ entry: "reply", input });
      return desk.replyResult;
    },
    dismissPendingTexts: async (input: unknown) => {
      desk.calls.push({ entry: "dismiss", input });
      return { status: "already_handled" };
    },
  }),
}));

import { POST as postReply } from "@/app/api/admin/inbox/[organizationId]/reply/route";
import { POST as postDismiss } from "@/app/api/admin/inbox/[organizationId]/dismiss/route";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const ID = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";

function request(body: unknown) {
  return new NextRequest("http://localhost/api/admin/inbox/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
const params = (organizationId: string) => ({ params: Promise.resolve({ organizationId }) });

beforeEach(() => {
  auth.role = "admin";
  desk.calls.length = 0;
  desk.replyResult = { status: "sent" };
});

describe("Inbox routes", () => {
  it("are admin-only", async () => {
    for (const role of ["client", "none"] as const) {
      auth.role = role;
      const reply = await postReply(request({ requestId: ID, body: "hi" }), params(ORG));
      const dismiss = await postDismiss(request({ pendingGroupId: ID }), params(ORG));
      expect(reply.status).toBe(role === "client" ? 403 : 401);
      expect(dismiss.status).toBe(role === "client" ? 403 : 401);
    }
    expect(desk.calls).toEqual([]);
  });

  it("reject malformed input before reaching the desk", async () => {
    expect((await postReply(request({ requestId: ID, body: "hi" }), params("nope"))).status).toBe(400);
    expect((await postReply(request({ requestId: "nope", body: "hi" }), params(ORG))).status).toBe(400);
    expect((await postReply(request({ requestId: ID, body: "   " }), params(ORG))).status).toBe(400);
    expect((await postReply(request({ requestId: ID, body: "x".repeat(1601) }), params(ORG))).status).toBe(400);
    expect((await postDismiss(request({ pendingGroupId: "nope" }), params(ORG))).status).toBe(400);
    expect(desk.calls).toEqual([]);
  });

  it("passes Kyle as the author and answers a reply that can't go out with Not sent and the reason", async () => {
    desk.replyResult = { status: "not_sent", reason: "opted_out" };

    const response = await postReply(request({ requestId: ID, body: " On it " }), params(ORG));

    expect(desk.calls).toEqual([
      {
        entry: "reply",
        input: { organizationId: ORG, requestId: ID, body: "On it", author: { id: "admin-1", email: "kyle@example.test" } },
      },
    ]);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ reason: "opted_out", error: expect.stringMatching(/^Not sent: /) });
  });

  it("answers ok for a double-submitted dismiss", async () => {
    const response = await postDismiss(request({ pendingGroupId: ID }), params(ORG));
    expect(response.status).toBe(200);
  });
});
