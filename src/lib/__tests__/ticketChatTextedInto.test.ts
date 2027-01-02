import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketChannel } from "@/types/crm";

const service = vi.hoisted(() => ({
  tables: [] as string[],
  inbound: [] as { from_number: string }[],
  optedOut: false,
}));

function client(rows: Record<string, unknown[]>, tables: string[] = []) {
  return {
    rpc: async () => ({ data: service.optedOut, error: null }),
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
  createAdminSupabaseClient: () => client({ inbound_texts: service.inbound }, service.tables),
}));

import { LOGGED_TICKET_NOTICE, ticketReplyDestination } from "@/lib/ticketChat";
import { loadTicketChat } from "@/lib/ticketChatData";

const now = new Date("2027-01-02T12:00:00.000Z");
const inboundText = {
  id: "cm-1",
  ticket_message_id: "m-1",
  direction: "in",
  body: "Any news?",
  created_at: "2027-01-02T11:00:00.000Z",
  delivery_status: null,
  delivery_error_code: null,
  send_finished_at: null,
  retry_of_id: null,
};
const message = {
  id: "m-1",
  body: "Any news?",
  visibility: "public",
  is_system: false,
  channel: "text",
  created_at: "2027-01-02T11:00:00.000Z",
  author_id: null,
  profiles: null,
};

function load(
  channel: TicketChannel,
  options: { audience?: "admin" | "client"; texted?: boolean; textingEnabled?: boolean; tables?: string[] } = {},
) {
  const texted = options.texted ?? true;
  service.inbound = texted ? [{ from_number: "+14785551234" }] : [];
  const db = client(
    {
      ticket_messages: texted ? [message] : [],
      text_conversation_messages: texted ? [inboundText] : [],
      contact_phone_numbers: [{ organization_id: "org-1", texting_enabled: options.textingEnabled ?? true }],
    },
    options.tables,
  );
  return loadTicketChat(
    db as unknown as SupabaseClient,
    { id: "t-1", organization_id: "org-1", channel, description: "Broken", created_at: "2027-01-02T10:00:00.000Z", created_by: null },
    { audience: options.audience ?? "admin", now },
  );
}

beforeEach(() => {
  service.tables = [];
  service.optedOut = false;
});

describe.each(["portal", "email"] as const)("reply destination on a %s Ticket", (channel) => {
  it("names the number that last texted into it", async () => {
    const expected = { label: "Text client", sendLabel: "Text (478) …-1234", notice: null };
    expect(ticketReplyDestination({ channel, textNumber: "+14785551234" })).toEqual(expected);
    expect((await load(channel)).destination).toEqual({ ...expected, attachmentWarning: expect.any(String) });
  });

  it("emails when nobody texted into it or the number can't be texted", async () => {
    expect((await load(channel, { texted: false })).destination).toMatchObject({ sendLabel: "Email client" });
    expect((await load(channel, { textingEnabled: false })).destination).toMatchObject({ sendLabel: "Email client" });
    service.optedOut = true;
    expect((await load(channel)).destination).toMatchObject({ sendLabel: "Email client" });
  });
});

describe("reply destination on a Logged ticket", () => {
  it("points to the client's Inbox conversation when it holds client texts", async () => {
    expect((await load("logged")).destination).toEqual({
      label: "Reply",
      sendLabel: "Save reply",
      notice: LOGGED_TICKET_NOTICE,
      inboxHref: "/admin/inbox/org-1",
    });
    expect(service.tables).not.toContain("inbound_texts");
  });

  it("has no pointer without client texts", async () => {
    expect((await load("logged", { texted: false })).destination).toEqual({
      label: "Reply",
      sendLabel: "Save reply",
      notice: LOGGED_TICKET_NOTICE,
    });
  });
});

it.each(["portal", "email", "logged"] as const)("gives the client no destination on a %s Ticket", async (channel) => {
  const tables: string[] = [];
  expect((await load(channel, { audience: "client", tables })).destination).toBeNull();
  expect(tables.sort()).toEqual(["ticket_attachments", "ticket_messages"]);
  expect(service.tables).not.toContain("inbound_texts");
});
