import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const desk = vi.hoisted(() => ({ calls: [] as unknown[], result: { status: "stale_view" } as unknown }));

vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => ({
    user: { id: "admin-1" },
    profile: { role: "admin", email: "kyle@example.test" },
    supabase: {},
  }),
}));
vi.mock("@/lib/ticketDesk/production", () => {
  const entry = async (input: unknown) => {
    desk.calls.push(input);
    return desk.result;
  };
  return {
    createProductionTicketDesk: () => ({
      replyInConversation: entry,
      dismissPendingTexts: entry,
      convertPendingTexts: entry,
      attachPendingTexts: entry,
    }),
  };
});

import { POST as attach } from "@/app/api/admin/inbox/[organizationId]/attach/route";
import { POST as convert } from "@/app/api/admin/inbox/[organizationId]/convert/route";
import { POST as dismiss } from "@/app/api/admin/inbox/[organizationId]/dismiss/route";
import { POST as reply } from "@/app/api/admin/inbox/[organizationId]/reply/route";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const ID = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";
const seen = { throughId: "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f61", textCount: 3 };

const routes = [
  ["reply", reply, { requestId: ID, body: "hi" }],
  ["dismiss", dismiss, { pendingGroupId: ID }],
  ["convert", convert, { pendingGroupId: ID }],
  ["attach", attach, { pendingGroupId: ID, ticketId: ID }],
] as const;

function call(route: (request: NextRequest, context: { params: Promise<{ organizationId: string }> }) => Promise<Response>, body: unknown) {
  return route(
    new NextRequest("http://example.test/api/admin/inbox/x", { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ organizationId: ORG }) },
  );
}

beforeEach(() => {
  desk.calls.length = 0;
  desk.result = { status: "stale_view" };
});

describe.each(routes)("Inbox %s route", (_name, route, body) => {
  it("passes what the page showed and answers 409 when it is out of date", async () => {
    const response = await call(route, { ...body, seen });
    expect(desk.calls).toEqual([expect.objectContaining({ seen })]);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ reason: "stale_view", error: expect.stringMatching(/out of date/) });
  });

  it("hands the desk null from a page opened before this shipped", async () => {
    expect((await call(route, body)).status).toBe(409);
    expect(desk.calls).toEqual([expect.objectContaining({ seen: null })]);
  });

  it("rejects a malformed view before reaching the desk", async () => {
    for (const bad of [{ ...seen, throughId: "nope" }, { ...seen, textCount: 0 }, { ...seen, textCount: 1.5 }, { throughId: ID }]) {
      expect((await call(route, { ...body, seen: bad })).status).toBe(400);
    }
    expect(desk.calls).toEqual([]);
  });
});
