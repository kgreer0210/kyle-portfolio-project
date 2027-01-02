import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ role: "admin" as "admin" | "client" | "none" }));
const desk = vi.hoisted(() => ({
  calls: [] as Array<{ entry: string; input: unknown }>,
  replyResult: { status: "sent" } as unknown,
  retryResult: { status: "sent" } as unknown,
  convertResult: { status: "converted" } as unknown,
  attachResult: { status: "attached" } as unknown,
  scheduled: [] as Array<() => unknown>,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    desk.scheduled.push(task);
  },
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
    retryText: async (input: unknown) => {
      desk.calls.push({ entry: "retry", input });
      return desk.retryResult;
    },
    dismissPendingTexts: async (input: unknown) => {
      desk.calls.push({ entry: "dismiss", input });
      return { status: "already_handled" };
    },
    convertPendingTexts: async (input: unknown) => {
      desk.calls.push({ entry: "convert", input });
      return desk.convertResult;
    },
    attachPendingTexts: async (input: unknown) => {
      desk.calls.push({ entry: "attach", input });
      return desk.attachResult;
    },
  }),
}));

import { POST as postReply } from "@/app/api/admin/inbox/[organizationId]/reply/route";
import { POST as postDismiss } from "@/app/api/admin/inbox/[organizationId]/dismiss/route";
import { POST as postRetry } from "@/app/api/admin/inbox/[organizationId]/retry/route";
import { POST as postConvert } from "@/app/api/admin/inbox/[organizationId]/convert/route";
import { POST as postAttach } from "@/app/api/admin/inbox/[organizationId]/attach/route";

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
  desk.retryResult = { status: "sent" };
  desk.scheduled.length = 0;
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
        input: {
          organizationId: ORG,
          requestId: ID,
          body: "On it",
          author: { id: "admin-1", email: "kyle@example.test" },
          expectedTo: null,
          seen: null,
        },
      },
    ]);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ reason: "opted_out", error: expect.stringMatching(/^Not sent: /) });
  });

  it("passes the number the reply box showed, and rejects one that isn't a phone number", async () => {
    expect(
      (await postReply(request({ requestId: ID, body: "hi", expectedTo: "not a number" }), params(ORG))).status,
    ).toBe(400);
    await postReply(request({ requestId: ID, body: "hi", expectedTo: "+14785550101" }), params(ORG));
    expect(desk.calls).toEqual([
      expect.objectContaining({ entry: "reply", input: expect.objectContaining({ expectedTo: "+14785550101" }) }),
    ]);
  });

  it("never answers ok for a repeat whose first send isn't known to have gone out, a reused draft, or a changed number", async () => {
    const cases = [
      [{ status: "in_flight", conversationMessageId: ID }, "in_flight", /still sending/i],
      [{ status: "unknown", conversationMessageId: ID }, "unknown", /^Status unknown/],
      [{ status: "conflict" }, "conflict", /^Not sent/],
      [{ status: "number_changed", to: "+14785550102" }, "number_changed", /new text arrived.*check the number/i],
    ] as const;
    for (const [result, reason, message] of cases) {
      desk.replyResult = result;
      const response = await postReply(request({ requestId: ID, body: "hi" }), params(ORG));
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toMatchObject({ reason });
      expect(body.error).toMatch(message);
      expect(body.ok).toBeUndefined();
    }
    desk.replyResult = { status: "duplicate", conversationMessageId: ID };
    expect((await postReply(request({ requestId: ID, body: "hi" }), params(ORG))).status).toBe(200);
  });

  it("answers ok for a double-submitted dismiss", async () => {
    const response = await postDismiss(request({ pendingGroupId: ID }), params(ORG));
    expect(response.status).toBe(200);
  });

  it("keeps Convert to Ticket and Add to Ticket admin-only, with input checked first", async () => {
    for (const role of ["client", "none"] as const) {
      auth.role = role;
      expect((await postConvert(request({ pendingGroupId: ID }), params(ORG))).status).toBe(role === "client" ? 403 : 401);
      expect((await postAttach(request({ pendingGroupId: ID, ticketId: ID }), params(ORG))).status).toBe(
        role === "client" ? 403 : 401,
      );
    }
    auth.role = "admin";
    expect((await postConvert(request({ pendingGroupId: "nope" }), params(ORG))).status).toBe(400);
    expect((await postConvert(request({ pendingGroupId: ID, title: "x".repeat(201) }), params(ORG))).status).toBe(400);
    expect((await postAttach(request({ pendingGroupId: ID, ticketId: "nope" }), params(ORG))).status).toBe(400);
    expect((await postAttach(request({ pendingGroupId: ID }), params("nope"))).status).toBe(400);
    expect(desk.calls).toEqual([]);
  });

  it("converts with Kyle's title and runs the follow-up after the response", async () => {
    const followUp = vi.fn(async () => {});
    desk.convertResult = { status: "converted", ticket: { id: ID, number: 12 }, followUp };

    const response = await postConvert(request({ pendingGroupId: ID, title: " Form broken " }), params(ORG));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ticketId: ID, ticketNumber: 12 });
    expect(desk.calls).toEqual([
      {
        entry: "convert",
        input: {
          organizationId: ORG,
          pendingGroupId: ID,
          title: "Form broken",
          seen: null,
          actor: { id: "admin-1", email: "kyle@example.test" },
        },
      },
    ]);
    expect(desk.scheduled).toEqual([followUp]);
  });

  it("answers a double-submitted convert with the existing Ticket", async () => {
    desk.convertResult = { status: "already_in_ticket", ticketId: ID };
    const response = await postConvert(request({ pendingGroupId: ID }), params(ORG));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticketId: ID });
  });

  it("adds to a Ticket, and refuses another client's Ticket", async () => {
    desk.attachResult = { status: "attached", ticketId: ID, reopened: true };
    const ok = await postAttach(request({ pendingGroupId: ID, ticketId: ID }), params(ORG));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ticketId: ID, reopened: true });
    expect(desk.calls.at(-1)).toEqual({
      entry: "attach",
      input: { organizationId: ORG, pendingGroupId: ID, ticketId: ID, seen: null },
    });

    desk.attachResult = { status: "ticket_not_found" };
    expect((await postAttach(request({ pendingGroupId: ID, ticketId: ID }), params(ORG))).status).toBe(404);
  });
});

describe("Inbox Try again route", () => {
  it("is admin-only and rejects malformed input before reaching the desk", async () => {
    for (const role of ["client", "none"] as const) {
      auth.role = role;
      const response = await postRetry(request({ conversationMessageId: ID }), params(ORG));
      expect(response.status).toBe(role === "client" ? 403 : 401);
    }
    auth.role = "admin";
    expect((await postRetry(request({ conversationMessageId: "nope" }), params(ORG))).status).toBe(400);
    expect((await postRetry(request({ conversationMessageId: ID }), params("nope"))).status).toBe(400);
    expect(desk.calls).toEqual([]);
  });

  it("hands the desk the text and Kyle, and answers ok for a send or a double-submit", async () => {
    for (const result of [{ status: "sent" }, { status: "duplicate", conversationMessageId: ID }]) {
      desk.calls.length = 0;
      desk.retryResult = result;
      const response = await postRetry(request({ conversationMessageId: ID }), params(ORG));
      expect(response.status).toBe(200);
      expect(desk.calls).toEqual([
        {
          entry: "retry",
          input: { organizationId: ORG, conversationMessageId: ID, author: { id: "admin-1", email: "kyle@example.test" } },
        },
      ]);
    }
  });

  it("never answers ok for a repeated Try again still sending or whose outcome is unknown", async () => {
    for (const status of ["in_flight", "unknown"] as const) {
      desk.retryResult = { status, conversationMessageId: ID };
      const response = await postRetry(request({ conversationMessageId: ID }), params(ORG));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ reason: status });
    }
  });

  it("answers Not sent with the reason, 409 for a text that hasn't failed, 404 for an unknown one", async () => {
    desk.retryResult = { status: "not_sent", reason: "opted_out" };
    const notSent = await postRetry(request({ conversationMessageId: ID }), params(ORG));
    expect(notSent.status).toBe(422);
    expect(await notSent.json()).toMatchObject({ reason: "opted_out", error: expect.stringMatching(/^Not sent: /) });

    desk.retryResult = { status: "not_retryable" };
    expect((await postRetry(request({ conversationMessageId: ID }), params(ORG))).status).toBe(409);
    desk.retryResult = { status: "not_found" };
    expect((await postRetry(request({ conversationMessageId: ID }), params(ORG))).status).toBe(404);
  });
});
