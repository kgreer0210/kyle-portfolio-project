import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createTestDesk as CreateTestDesk } from "@/lib/ticketDesk/testing";

type Row = Record<string, unknown>;

const world = vi.hoisted(() => ({
  desk: null as unknown,
  tables: {} as Record<string, Row[]>,
}));

vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return {
      webhooks: { verify: ({ payload }: { payload: string }) => JSON.parse(payload) },
      emails: {
        receiving: {
          get: async () => ({
            data: { text: "Please wire the deposit today.", html: null, headers: {}, attachments: [] },
            error: null,
          }),
          attachments: { list: async () => ({ data: { object: "list", has_more: false, data: [] }, error: null }) },
        },
      },
    };
  }),
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({
    from(table: string) {
      let rows = world.tables[table] ?? [];
      const query = {
        select: () => query,
        eq(column: string, value: unknown) {
          rows = rows.filter((row) => row[column] === value);
          return query;
        },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      };
      return query;
    },
  }),
}));

vi.mock("@/lib/ticketDesk/production", () => ({ createProductionTicketDesk: () => world.desk }));

import { POST } from "@/app/api/email/inbound/route";
import { buildReplyAddress } from "@/lib/inboundEmail";
import { createTestDesk } from "@/lib/ticketDesk/testing";

const config = { domain: "reply.example.com", secret: "test-secret" };
const ticketId = "0b8a3a5e-2f61-4c6e-9d0a-6b1b8c1f0e11";
let fakes: ReturnType<typeof CreateTestDesk>;

/** An `email.received` event in the shape Resend documents. */
async function deliver(from: string) {
  const response = await POST(
    new NextRequest("https://kygrsolutions.test/api/email/inbound", {
      method: "POST",
      body: JSON.stringify({
        type: "email.received",
        created_at: "2026-12-01T12:00:00.000Z",
        data: {
          email_id: "56761188-7520-42d8-8898-ff6fc54ce618",
          created_at: "2026-12-01T12:00:00.000Z",
          from,
          to: [buildReplyAddress(ticketId, config)],
          bcc: [],
          cc: [],
          received_for: [],
          message_id: "<111-222-333@email.example.com>",
          subject: "Re: New reply on ticket",
          attachments: [],
        },
      }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.stubEnv("INBOUND_REPLY_DOMAIN", config.domain);
  vi.stubEnv("INBOUND_REPLY_SECRET", config.secret);
  vi.stubEnv("RESEND_WEBHOOK_SECRET", "whsec_test");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("CRM_ADMIN_EMAILS", "listed@kygr.test");
  vi.stubEnv("CONTACT_EMAIL", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  fakes = createTestDesk();
  world.desk = fakes.desk;
  fakes.store.addOrganization({ id: "org-1", name: "Acme", memberEmails: ["jane@acme.test"] });
  fakes.store.seedTicket({ id: ticketId, organizationId: "org-1", status: "waiting_on_client" });
  world.tables = {
    profiles: [
      { id: "user-1", email: "jane@acme.test", role: "client", status: "active" },
      { id: "admin-1", email: "kyle@kygr.test", role: "admin", status: "active" },
      { id: "user-2", email: "listed@kygr.test", role: "client", status: "active" },
    ],
    organization_members: [
      { id: "m-1", user_id: "user-1", organization_id: "org-1" },
      { id: "m-2", user_id: "user-2", organization_id: "org-1" },
    ],
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("inbound email from an admin address", () => {
  function expectRefused(answer: Awaited<ReturnType<typeof deliver>>) {
    expect(answer).toEqual({ status: 200, body: { ok: false, status: "ignored", reason: "admin_sender" } });
    expect(fakes.store.messagesFor(ticketId)).toEqual([]);
    expect(fakes.store.tickets.get(ticketId)?.status).toBe("waiting_on_client");
    expect(fakes.mailer.sent).toEqual([]);
  }

  it("is refused and reaches no client", async () => {
    expectRefused(await deliver("kyle@kygr.test"));
  });

  it("is refused, never posted as a client, when the admin is also a member", async () => {
    world.tables.organization_members.push({ id: "m-3", user_id: "admin-1", organization_id: "org-1" });
    expectRefused(await deliver("kyle@kygr.test"));
  });

  it("is refused when a configured admin address has a client profile", async () => {
    expectRefused(await deliver("listed@kygr.test"));
  });

  it("leaves client replies working", async () => {
    const answer = await deliver("jane@acme.test");
    expect(answer.body).toMatchObject({ ok: true, status: "posted" });
    expect(fakes.store.messagesFor(ticketId)).toMatchObject([{ authorId: "user-1", channel: "email" }]);
    expect(fakes.store.tickets.get(ticketId)?.status).toBe("open");
  });
});
