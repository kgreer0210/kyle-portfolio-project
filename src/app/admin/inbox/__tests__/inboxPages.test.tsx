// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** What each table read answers, by table name. */
const tables = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  filters: [] as Array<[string, string, unknown]>,
  orders: [] as Array<[string, string, unknown]>,
}));
const auth = vi.hoisted(() => ({ requireAdminUser: vi.fn() }));

vi.mock("@/lib/auth", () => auth);
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ refresh: () => {} }),
}));

/**
 * A Supabase read: every filter returns itself; awaiting it answers the
 * table's rows, cut by `limit` and `range` as PostgREST would.
 */
function query(table: string) {
  const builder: Record<string, unknown> = {};
  let window: [number, number] | null = null;
  for (const method of ["select", "in", "is", "not"]) builder[method] = () => builder;
  builder.order = (column: string, options?: unknown) => {
    tables.orders.push([table, column, options]);
    return builder;
  };
  builder.limit = (count: number) => {
    window = [0, count - 1];
    return builder;
  };
  builder.range = (from: number, to: number) => {
    window = [from, to];
    return builder;
  };
  builder.eq = (column: string, value: unknown) => {
    tables.filters.push([table, column, value]);
    return builder;
  };
  const answer = () => {
    const all = tables.rows[table] ?? [];
    const data = Array.isArray(all) && window ? all.slice(window[0], window[1] + 1) : all;
    return { data, error: null, count: Array.isArray(all) ? all.length : 0 };
  };
  builder.maybeSingle = async () => {
    const data = tables.rows[table];
    return { data: Array.isArray(data) ? (data[0] ?? null) : (data ?? null), error: null };
  };
  builder.then = (resolve: (value: unknown) => unknown) => resolve(answer());
  return builder;
}

import InboxPage from "../page";
import ConversationPage from "../[organizationId]/page";

function html(node: React.ReactNode) {
  const container = document.createElement("div");
  container.innerHTML = renderToString(node);
  return container;
}

beforeEach(() => {
  tables.rows = {};
  tables.filters = [];
  tables.orders = [];
  auth.requireAdminUser.mockReset();
  auth.requireAdminUser.mockResolvedValue({ supabase: { from: query } });
});

describe("/admin/inbox", () => {
  it("requires an admin before reading anything", async () => {
    auth.requireAdminUser.mockImplementationOnce(async () => {
      throw new Error("NEXT_REDIRECT /portal");
    });

    await expect(InboxPage()).rejects.toThrow("NEXT_REDIRECT");
  });

  it("lists clients by latest text, each linking to their conversation, with a pending badge", async () => {
    tables.rows.text_conversations = [
      { organization_id: "org-2", last_message_at: "2026-12-04T12:00:00Z", organizations: { name: "Globex" } },
      { organization_id: "org-1", last_message_at: "2026-12-04T10:00:00Z", organizations: { name: "Acme" } },
    ];
    tables.rows.text_conversation_messages = [{ organization_id: "org-1" }, { organization_id: "org-1" }];

    const page = html(await InboxPage());

    const links = [...page.querySelectorAll("a[href^='/admin/inbox/']")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/admin/inbox/org-2", "/admin/inbox/org-1"]);
    expect(links[0].textContent).toContain("Globex");
    expect(links[0].textContent).not.toMatch(/pending/i);
    expect(links[1].textContent).toContain("Acme");
    expect(links[1].textContent).toContain("2 pending");
  });

  it("lists every client, past the first page, with full pending counts", async () => {
    tables.rows.text_conversations = Array.from({ length: 1001 }, (_, index) => ({
      organization_id: `org-${index}`,
      last_message_at: "2026-12-04T10:00:00Z",
      organizations: { name: `Client ${index}` },
    }));
    tables.rows.text_conversation_messages = Array.from({ length: 1001 }, () => ({ organization_id: "org-1000" }));

    const page = html(await InboxPage());

    const links = [...page.querySelectorAll("a[href^='/admin/inbox/']")];
    expect(links).toHaveLength(1001);
    expect(links.at(-1)?.textContent).toContain("Client 1000");
    expect(links.at(-1)?.textContent).toContain("1001 pending");
  });

  it("says so when nobody has texted", async () => {
    const page = html(await InboxPage());

    expect(page.textContent).toContain("No texts yet");
  });
});

describe("/admin/inbox/[organizationId]", () => {
  const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
  const params = Promise.resolve({ organizationId: ORG });

  it("requires an admin before reading anything", async () => {
    auth.requireAdminUser.mockImplementationOnce(async () => {
      throw new Error("NEXT_REDIRECT /portal");
    });

    await expect(ConversationPage({ params })).rejects.toThrow("NEXT_REDIRECT");
  });

  const texts = [
    {
      id: "cm-2",
      direction: "in",
      body: "got it, thanks",
      from_number: "+14785550101",
      created_at: "2026-12-04T11:00:00Z",
      pending_state: "pending",
      pending_group_id: "group-1",
      ticket_id: null,
      tickets: null,
    },
    {
      id: "cm-1",
      direction: "in",
      body: "the footer link is wrong",
      from_number: "+14785550101",
      created_at: "2026-12-04T10:00:00Z",
      pending_state: null,
      pending_group_id: null,
      ticket_id: "ticket-12",
      tickets: { number: 12 },
    },
  ];

  it("shows the client's texts as a chat, oldest first, marking pending ones and linking joined ones to their Ticket", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = texts;
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.querySelector("h2")?.textContent).toContain("Acme");
    const bubbles = [...page.querySelectorAll("[data-chat-item]")];
    expect(bubbles.map((bubble) => bubble.querySelector(".chat-bubble-body")?.textContent)).toEqual([
      "the footer link is wrong",
      "got it, thanks",
    ]);
    expect(bubbles.map((bubble) => bubble.getAttribute("data-side"))).toEqual(["start", "start"]);
    expect(bubbles[0].querySelector("a")?.getAttribute("href")).toBe("/admin/tickets/ticket-12");
    expect(bubbles[0].querySelector("a")?.textContent).toBe("#12");
    expect(bubbles[1].getAttribute("data-pending")).toBe("true");
    expect(bubbles[0].getAttribute("data-pending")).toBeNull();
    expect(bubbles[0].textContent).toContain("Jane Doe");
    expect(page.textContent).toContain("1 pending text");
    expect(page.textContent).toContain("No reply needed");
  });

  it("names the number a reply goes to: the one that last texted", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = texts;
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.querySelector("button[type='submit']")?.textContent).toBe("Text (478) …-0101");
  });

  it("says there's nobody to text when that number is no longer saved to the client", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = texts;
    tables.rows.contact_phone_numbers = [];

    const page = html(await ConversationPage({ params }));

    expect(page.textContent).toContain("Nobody to text");
    expect(page.querySelector("textarea")?.hasAttribute("disabled")).toBe(true);
  });

  it("is not found for an ID that isn't a UUID, before reading anything", async () => {
    await expect(ConversationPage({ params: Promise.resolve({ organizationId: "not-a-uuid" }) })).rejects.toThrow(
      "NEXT_NOT_FOUND",
    );
    expect(tables.filters).toEqual([]);
  });

  it("is not found for an unknown client", async () => {
    await expect(ConversationPage({ params })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("offers Convert and Add to Ticket for answered texts, with the client's own Tickets", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      { ...texts[0], body: "the form is broken\nsince Monday", pending_state: "answered" },
      texts[1],
    ];
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];
    tables.rows.tickets = [{ id: "ticket-12", number: 12, title: "Footer link", status: "done" }];

    const page = html(await ConversationPage({ params }));

    expect(page.textContent).toContain("1 text in no Ticket");
    expect(page.textContent).toContain("Convert to Ticket");
    expect(page.textContent).toContain("Add to Ticket");
    expect(page.textContent).not.toContain("No reply needed");
    expect(tables.filters).toContainEqual(["tickets", "organization_id", ORG]);
  });

  it("counts a pending group beyond the texts shown", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = Array.from({ length: 201 }, (_, index) => ({
      ...texts[0],
      id: `cm-${201 - index}`,
      created_at: new Date(Date.UTC(2026, 11, 4, 10, 0, 201 - index)).toISOString(),
    }));
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.querySelectorAll("[data-chat-item]")).toHaveLength(200);
    expect(page.textContent).toContain("201 pending texts");
  });

  it("offers Convert and Add for an earlier group still in no Ticket", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      { ...texts[0], pending_state: "converted", ticket_id: "ticket-13", tickets: { number: 13 } },
      {
        ...texts[0],
        id: "cm-0",
        body: "old question about hosting",
        created_at: "2026-12-01T10:00:00Z",
        pending_state: "archived",
        pending_group_id: "group-0",
      },
    ];
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.textContent).toContain("Earlier texts in no Ticket");
    expect(page.textContent).toContain("old question about hosting");
    expect(page.textContent).not.toContain("No reply needed");
  });

  it("reads the latest texts newest first, ties broken by ID as the database does", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = texts;
    tables.rows.contact_phone_numbers = [];

    await ConversationPage({ params });

    const orders = tables.orders.filter(([table]) => table === "text_conversation_messages").slice(0, 2);
    expect(orders).toEqual([
      ["text_conversation_messages", "created_at", { ascending: false }],
      ["text_conversation_messages", "id", { ascending: false }],
    ]);
  });

  it("keeps a still-pending group on the main bar, with No reply needed, when a newer group isn't pending", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      { ...texts[0], pending_state: "answered" },
      {
        ...texts[0],
        id: "cm-0",
        body: "this is Sam, new number",
        from_number: "+14785550999",
        created_at: "2026-12-04T09:00:00Z",
        pending_state: "pending",
        pending_group_id: "group-0",
      },
    ];
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.textContent).toContain("1 pending text");
    expect(page.textContent).toContain("No reply needed");
    expect(page.textContent).toContain("Earlier texts in no Ticket");
    expect(page.textContent).toContain("got it, thanks");
  });

  it("finds a pending group older than the texts shown", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      ...Array.from({ length: 200 }, (_, index) => ({
        id: `out-${index}`,
        direction: "out",
        body: `reply ${index}`,
        from_number: "+14787775799",
        created_at: new Date(Date.UTC(2026, 11, 4, 12, 0, 200 - index)).toISOString(),
        pending_state: null,
        pending_group_id: null,
        ticket_id: null,
        tickets: null,
        delivery_status: "delivered",
      })),
      texts[0],
    ];
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.textContent).toContain("1 pending text");
    expect(page.textContent).toContain("No reply needed");
  });

  it("has no Convert or Add once the latest texts are in a Ticket", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      { ...texts[0], pending_state: "converted", ticket_id: "ticket-13", tickets: { number: 13 } },
      texts[1],
    ];
    tables.rows.contact_phone_numbers = [{ phone_e164: "+14785550101", contact_name: "Jane Doe" }];

    const page = html(await ConversationPage({ params }));

    expect(page.textContent).not.toContain("Convert to Ticket");
    const chips = [...page.querySelectorAll("[data-chat-item] a")].map((link) => link.textContent);
    expect(chips).toEqual(["#12", "#13"]);
  });
});
