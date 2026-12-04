// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** What each table read answers, by table name. */
const tables = vi.hoisted(() => ({ rows: {} as Record<string, unknown> }));
const auth = vi.hoisted(() => ({ requireAdminUser: vi.fn() }));

vi.mock("@/lib/auth", () => auth);
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

/** A Supabase read: every filter returns itself; awaiting it answers the table's rows. */
function query(table: string) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "order", "limit"]) builder[method] = () => builder;
  const answer = () => {
    const data = tables.rows[table] ?? [];
    return { data, error: null, count: Array.isArray(data) ? data.length : 0 };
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

  it("says so when nobody has texted", async () => {
    const page = html(await InboxPage());

    expect(page.textContent).toContain("No texts yet");
  });
});

describe("/admin/inbox/[organizationId]", () => {
  const params = Promise.resolve({ organizationId: "org-1" });

  it("requires an admin before reading anything", async () => {
    auth.requireAdminUser.mockImplementationOnce(async () => {
      throw new Error("NEXT_REDIRECT /portal");
    });

    await expect(ConversationPage({ params })).rejects.toThrow("NEXT_REDIRECT");
  });

  it("shows the client's texts oldest first, marking pending ones and linking joined ones to their Ticket", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      {
        id: "cm-2",
        direction: "in",
        body: "got it, thanks",
        from_number: "+14785550101",
        created_at: "2026-12-04T11:00:00Z",
        pending_state: "pending",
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
        ticket_id: "ticket-12",
        tickets: { number: 12 },
      },
    ];

    const page = html(await ConversationPage({ params }));

    expect(page.querySelector("h2")?.textContent).toContain("Acme");
    const texts = [...page.querySelectorAll("li")];
    expect(texts.map((text) => text.querySelector("p[data-part='text-body']")?.textContent)).toEqual([
      "the footer link is wrong",
      "got it, thanks",
    ]);
    expect(texts[0].querySelector("a")?.getAttribute("href")).toBe("/admin/tickets/ticket-12");
    expect(texts[0].querySelector("a")?.textContent).toBe("#12");
    expect(texts[1].textContent).toContain("Pending");
    expect(texts[0].textContent).not.toContain("Pending");
    expect(texts[0].textContent).toContain("+14785550101");
  });

  it("wraps long words inside a text, so nothing scrolls sideways on a phone", async () => {
    tables.rows.organizations = [{ id: "org-1", name: "Acme" }];
    tables.rows.text_conversation_messages = [
      {
        id: "cm-1",
        direction: "in",
        body: "x".repeat(300),
        from_number: "+14785550101",
        created_at: "2026-12-04T10:00:00Z",
        pending_state: "pending",
        ticket_id: null,
        tickets: null,
      },
    ];

    const page = html(await ConversationPage({ params }));

    expect(page.querySelector("p[data-part='text-body']")?.className).toContain("[overflow-wrap:anywhere]");
    expect(page.querySelector("li")?.className).toContain("min-w-0");
  });

  it("is not found for an unknown client", async () => {
    await expect(ConversationPage({ params })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
