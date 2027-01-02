import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * A recording fake Supabase client: every `from(table)` query and the
 * filters chained on it, answered from canned rows per table.
 */
interface RecordedQuery {
  table: string;
  select: string | null;
  filters: Array<[string, string, unknown]>;
}

function recordingClient(
  rowsByTable: Record<string, unknown[]>,
  errorsByTable: Record<string, unknown> = {},
  rpcAnswers: Record<string, unknown> = {},
) {
  const queries: RecordedQuery[] = [];
  const rpcs: Array<{ name: string; args: unknown }> = [];
  const client = {
    rpc(name: string, args: unknown) {
      rpcs.push({ name, args });
      return Promise.resolve({ data: rpcAnswers[name] ?? null, error: null });
    },
    from(table: string) {
      const query: RecordedQuery = { table, select: null, filters: [] };
      queries.push(query);
      const error = errorsByTable[table] ?? null;
      const result = () => Promise.resolve({ data: error ? null : (rowsByTable[table] ?? []), error });
      const builder: Record<string, unknown> = {
        select(columns: string) {
          query.select = columns;
          return builder;
        },
        eq(column: string, value: unknown) {
          query.filters.push(["eq", column, value]);
          return builder;
        },
        in(column: string, value: unknown) {
          query.filters.push(["in", column, value]);
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: () =>
          Promise.resolve(error ? { data: null, error } : { data: (rowsByTable[table] ?? [])[0] ?? null, error: null }),
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
          return result().then(resolve, reject);
        },
      };
      return builder;
    },
    storage: {
      from: () => ({
        createSignedUrl: (path: string) => Promise.resolve({ data: { signedUrl: `https://files/${path}` } }),
      }),
    },
  };
  return { client, queries, rpcs };
}

const serviceRole = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => serviceRole.current }));

import { loadTicketChat } from "@/lib/ticketChatData";
import { SafeOperationError } from "@/lib/safeError";

const ticket = {
  id: "ticket-12",
  organization_id: "org-1",
  channel: "text" as const,
  description: "the footer link is wrong",
  created_at: "2026-12-03T15:00:00.000Z",
  created_by: "client-1",
};

// What a misconfigured database might hand back anyway: the loader must
// still never put it in the client's timeline.
const leakyMessages = [
  {
    id: "msg-reply",
    body: "On it",
    visibility: "public",
    is_system: false,
    channel: "portal",
    created_at: "2026-12-04T15:01:00.000Z",
    author_id: "kyle-1",
  },
  {
    id: "msg-note",
    body: "Check DNS first",
    visibility: "internal",
    is_system: false,
    channel: "portal",
    created_at: "2026-12-04T15:02:00.000Z",
    author_id: "kyle-1",
  },
  {
    id: "msg-triage",
    body: "AI TRIAGE (internal — not visible to the client)\n\nSummary: secret",
    visibility: "internal",
    is_system: true,
    channel: "text",
    created_at: "2026-12-04T14:00:00.000Z",
    author_id: null,
  },
];

const leakyAttachments = [
  { id: "att-public", storage_path: "org-1/ticket-12/root/shot.png", file_name: "shot.png", file_size: 1024, message_id: null, visibility: "public" },
  { id: "att-note", storage_path: "org-1/ticket-12/msg-note/dns.txt", file_name: "dns.txt", file_size: 10, message_id: "msg-note", visibility: "internal" },
];

const profiles = [
  { id: "kyle-1", full_name: "Kyle Greer", role: "admin" },
  { id: "client-1", full_name: "Jane Doe", role: "client" },
];

const conversationRows = [
  {
    id: "cm-reply",
    ticket_message_id: "msg-reply",
    direction: "out",
    body: "On it",
    created_at: "2026-12-04T15:01:00.000Z",
    delivery_status: "undelivered",
    delivery_error_code: "30003",
    retry_of_id: null,
  },
];

const now = new Date("2026-12-04T20:00:00.000Z");

describe("loadTicketChat for the client", () => {
  let user: ReturnType<typeof recordingClient>;
  let admin: ReturnType<typeof recordingClient>;

  beforeEach(() => {
    const rows = {
      ticket_messages: leakyMessages,
      ticket_attachments: leakyAttachments,
      text_conversation_messages: conversationRows,
      text_conversations: [{ id: "conv-1" }],
      profiles,
      inbound_texts: [{ from_number: "+14785550101" }],
    };
    user = recordingClient(rows);
    admin = recordingClient(rows);
    serviceRole.current = admin.client;
  });

  async function load() {
    return loadTicketChat(user.client as unknown as SupabaseClient, ticket, { audience: "client", now });
  }

  it("queries only the Ticket's public messages and attachments on the client's connection", async () => {
    await load();
    expect(user.queries.map((query) => query.table).sort()).toEqual(["ticket_attachments", "ticket_messages"]);
    for (const query of user.queries) {
      expect(query.filters).toContainEqual(["eq", "ticket_id", "ticket-12"]);
      expect(query.filters).toContainEqual(["eq", "visibility", "public"]);
    }
    // No profile embed: it would carry the author's email.
    expect(user.queries.find((query) => query.table === "ticket_messages")?.select).not.toMatch(/profiles|email/);
  });

  it("never reads the conversation tables or the texts, on either connection", async () => {
    await load();
    const tables = [...user.queries, ...admin.queries].map((query) => query.table);
    expect(tables).not.toContain("text_conversations");
    expect(tables).not.toContain("text_conversation_messages");
    expect(tables).not.toContain("inbound_texts");
    expect(tables).not.toContain("contact_phone_numbers");
  });

  it("uses the service role only for author names, never emails", async () => {
    await load();
    for (const query of admin.queries) {
      expect(query.table).toBe("profiles");
      expect(query.select).not.toMatch(/email/);
    }
  });

  it("puts no internal rows, triage or delivery status in the timeline, even if the database returns them", async () => {
    const chat = await load();
    expect(chat.destination).toBeNull();
    expect(chat.items.map((item) => item.id)).toEqual(["ticket-12:opened", "msg-reply"]);
    const json = JSON.stringify(chat.items);
    for (const secret of ["Check DNS", "AI TRIAGE", "dns.txt", "cm-reply", "undelivered", "30003", "+1478"]) {
      expect(json).not.toContain(secret);
    }
    expect(chat.items[0]).toMatchObject({ kind: "client_message", authorLabel: "Jane Doe" });
    expect(chat.items[1]).toMatchObject({ kind: "kyle_message", authorLabel: "Kyle Greer", delivery: null });
  });

  it("logs a failed read without the database's message, which can echo a number or a text", async () => {
    const leaky = { message: "row for +14785550101: the footer link is wrong", details: "+14785550101", code: "XX000" };
    const failing = recordingClient(
      { ticket_messages: leakyMessages, text_conversations: [{ id: "conv-1" }], profiles },
      { ticket_attachments: leaky, text_conversation_messages: leaky, contact_phone_numbers: leaky },
    );
    serviceRole.current = recordingClient({ profiles }, { inbound_texts: leaky }).client;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await loadTicketChat(failing.client as unknown as SupabaseClient, ticket, { audience: "admin", now });

    expect(logged).toHaveBeenCalled();
    const output = JSON.stringify(logged.mock.calls);
    expect(output).not.toContain("+1478");
    expect(output).not.toContain("footer link");
    logged.mockRestore();
  });

  it("the admin view does read the conversation texts (the recorder sees them)", async () => {
    await loadTicketChat(user.client as unknown as SupabaseClient, ticket, { audience: "admin", now });
    expect(user.queries.map((query) => query.table)).toContain("text_conversation_messages");
  });
});

describe("loadTicketChat for the admin", () => {
  const rows = {
    ticket_messages: leakyMessages,
    ticket_attachments: leakyAttachments,
    text_conversation_messages: conversationRows,
    profiles,
    contact_phone_numbers: [{ organization_id: "org-1", texting_enabled: true }],
  };

  function serviceRoleWith(optedOut: boolean) {
    const service = recordingClient(
      { profiles, inbound_texts: [{ from_number: "+14785550101" }] },
      {},
      { sms_is_opted_out: optedOut },
    );
    serviceRole.current = service.client;
    return service;
  }

  async function load() {
    const user = recordingClient(rows);
    return loadTicketChat(user.client as unknown as SupabaseClient, ticket, { audience: "admin", now });
  }

  it("offers to text the number that last texted, saved with texting on and not opted out", async () => {
    serviceRoleWith(false);
    expect((await load()).destination).toMatchObject({ label: "Text client", sendLabel: expect.stringMatching(/^Text /) });
  });

  it("says Email client when that number texted STOP, checked on the server's service role", async () => {
    const service = serviceRoleWith(true);
    expect((await load()).destination).toMatchObject({ sendLabel: "Email client" });
    expect(service.rpcs).toEqual([{ name: "sms_is_opted_out", args: { p_phone_e164: "+14785550101" } }]);
  });

  it("fails with a content-free error when the messages can't be read", async () => {
    const leaky = { message: "row for +14785550101", details: "+14785550101", code: "XX000" };
    serviceRoleWith(false);
    const user = recordingClient(rows, { ticket_messages: leaky });

    const error = await loadTicketChat(user.client as unknown as SupabaseClient, ticket, {
      audience: "admin",
      now,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SafeOperationError);
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify({ ...(error as object), message: (error as Error).message })).not.toContain("+1478");
  });
});

describe("loadTicketChat attachment links", () => {
  it.each(["client", "admin"] as const)("signs only files in this Ticket's folder for the %s", async (audience) => {
    const rows = {
      ticket_messages: leakyMessages,
      profiles,
      ticket_attachments: [
        ...leakyAttachments,
        { id: "att-other", storage_path: "org-1/ticket-99/root/other.png", file_name: "other.png", file_size: 10, message_id: null, visibility: "public" },
      ],
    };
    serviceRole.current = recordingClient(rows).client;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const chat = await loadTicketChat(recordingClient(rows).client as unknown as SupabaseClient, ticket, { audience, now });

    logged.mockRestore();
    expect(chat.items[0]).toMatchObject({
      attachments: [
        { id: "att-public", href: "https://files/org-1/ticket-12/root/shot.png" },
        { id: "att-other", href: null },
      ],
    });
    if (audience === "admin") {
      expect(JSON.stringify(chat.items)).toContain("https://files/org-1/ticket-12/msg-note/dns.txt");
    }
  });
});
