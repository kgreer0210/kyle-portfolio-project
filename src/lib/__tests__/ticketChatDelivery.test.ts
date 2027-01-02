import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

const service = vi.hoisted(() => ({ tables: [] as string[] }));

function client(rows: Record<string, unknown[]>, tables: string[] = []) {
  return {
    rpc: async () => ({ data: false, error: null }),
    from(table: string) {
      tables.push(table);
      const data = rows[table] ?? [];
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => ({ data: data[0] ?? null, error: null }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data, error: null }).then(resolve),
      };
      return builder;
    },
  };
}

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => client({ profiles: [{ id: "kyle-1", full_name: "Kyle", role: "admin" }] }, service.tables),
}));

import { loadTicketChat } from "@/lib/ticketChatData";

const now = new Date("2027-01-02T12:00:00.000Z");
const ticket = {
  id: "t-1",
  organization_id: "org-1",
  channel: "portal" as const,
  description: "Broken",
  created_at: "2027-01-02T10:00:00.000Z",
  created_by: null,
};
const message = {
  id: "m-1",
  body: "On it",
  visibility: "public",
  is_system: false,
  channel: "portal",
  created_at: "2027-01-02T11:00:00.000Z",
  author_id: "kyle-1",
  profiles: { full_name: "Kyle", role: "admin" },
};
const failed = {
  message_id: "m-1",
  status: "failed",
  failure: "email",
  emailed_audiences: [] as string[],
  updated_at: "2027-01-02T11:00:00+00:00",
};

async function load(
  deliveries: unknown[],
  options: { audience?: "admin" | "client"; channel?: "portal" | "text" | "logged"; texts?: unknown[] } = {},
  tables: string[] = [],
) {
  const db = client({ ticket_messages: [message], ticket_deliveries: deliveries, text_conversation_messages: options.texts ?? [] }, tables);
  const chat = await loadTicketChat(
    db as unknown as SupabaseClient,
    { ...ticket, channel: options.channel ?? "portal" },
    { audience: options.audience ?? "admin", now },
  );
  const item = chat.items.find((entry) => entry.id === "m-1");
  return item && "delivery" in item ? item.delivery : null;
}

describe("reply delivery in the Ticket chat", () => {
  it("shows a failed reply as not delivered, with Try again", async () => {
    expect(await load([failed])).toEqual({
      state: "not_delivered",
      detail: "The email couldn't be sent",
      retryable: true,
      retryReply: true,
    });
  });

  it("says when only some contacts missed it, or the lookup failed", async () => {
    expect(await load([{ ...failed, emailed_audiences: ["portal"] }])).toMatchObject({
      detail: "Some contacts didn't get the email",
    });
    expect(await load([{ ...failed, failure: "recipients_lookup" }])).toMatchObject({
      detail: "Couldn't look up the client's email",
    });
  });

  it("never says it was sent by email instead when delivery failed", async () => {
    const texts = [
      {
        id: "cm-1",
        ticket_message_id: "m-1",
        direction: "out",
        body: "On it",
        created_at: message.created_at,
        delivery_status: "email_fallback",
        delivery_error_code: null,
        send_finished_at: null,
        retry_of_id: null,
      },
    ];
    expect(await load([failed], { channel: "text", texts })).toMatchObject({ state: "not_delivered" });
    expect(await load([{ ...failed, status: "sent", failure: null }], { channel: "text", texts })).toEqual({
      state: "email_fallback",
    });
  });

  it("marks an uncertain send or a dead retry as unknown, and a live retry as sending", async () => {
    expect(await load([{ ...failed, status: "uncertain" }])).toMatchObject({ state: "unknown", retryable: true });
    expect(await load([{ ...failed, status: "sending" }])).toMatchObject({ state: "unknown", retryable: true });
    expect(await load([{ ...failed, status: "sending", updated_at: "2027-01-02T11:59:00+00:00" }])).toEqual({
      state: "sending",
    });
  });

  it("adds nothing for sent, recipient-less, historical or Logged replies", async () => {
    expect(await load([{ ...failed, status: "sent", failure: null }])).toBeNull();
    expect(await load([{ ...failed, status: "no_recipients", failure: null }])).toBeNull();
    expect(await load([])).toBeNull();
    expect(await load([failed], { channel: "logged" })).toBeNull();
  });

  it("never reads or shows delivery outcomes for the client", async () => {
    const tables: string[] = [];
    service.tables = [];
    expect(await load([failed], { audience: "client" }, tables)).toBeNull();
    expect([...tables, ...service.tables]).not.toContain("ticket_deliveries");
  });
});
