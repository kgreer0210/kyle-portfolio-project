import { describe, expect, it } from "vitest";
import {
  createNotionTasks,
  getNotionConfig,
  NotionApiError,
  parseNotionPageId,
} from "@/lib/notionTasks";
import type { DeskTicket } from "@/lib/ticketDesk/ports";

const config = { token: "secret_test", tasksDatabaseId: "6d464b5aafef4bd0bd000b83ae4b90f3" };

const ticket: DeskTicket = {
  id: "ticket-uuid-1",
  number: 12,
  organizationId: "org-1",
  organizationName: "Acme",
  createdBy: "user-1",
  type: "request",
  channel: "portal",
  status: "open",
  priority: "high",
  category: "website",
  title: "Contact form broken",
  description: "Submissions aren't arriving.",
  doneAt: null,
  lastActivityAt: "2026-12-02T15:00:00.000Z",
  aiTriagedAt: null,
  createdAt: "2026-12-02T15:00:00.000Z",
  revision: "2026-12-02T15:00:00.000Z",
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(respond: (call: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    };
    calls.push(call);
    const { status = 200, json } = respond(call);
    return new Response(JSON.stringify(json), { status });
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

describe("getNotionConfig", () => {
  it("is off unless both the token and the Tasks database are set", () => {
    expect(getNotionConfig({})).toBeNull();
    expect(getNotionConfig({ NOTION_API_TOKEN: "secret_x" })).toBeNull();
    expect(
      getNotionConfig({ NOTION_API_TOKEN: " secret_x ", NOTION_TASKS_DATABASE_ID: "db-1" }),
    ).toEqual({ token: "secret_x", tasksDatabaseId: "db-1" });
  });
});

describe("parseNotionPageId", () => {
  it("reads the page ID from a Notion link or a bare ID", () => {
    expect(
      parseNotionPageId("https://www.notion.so/kygr/Acme-Inc-3f47783b213581b69366f851e45bfe9c?pvs=4"),
    ).toBe("3f47783b-2135-81b6-9366-f851e45bfe9c");
    expect(parseNotionPageId("https://app.notion.com/p/3f47783b213581b69366f851e45bfe9c")).toBe(
      "3f47783b-2135-81b6-9366-f851e45bfe9c",
    );
    expect(parseNotionPageId("3f47783b-2135-81b6-9366-f851e45bfe9c")).toBe(
      "3f47783b-2135-81b6-9366-f851e45bfe9c",
    );
  });

  it("rejects anything that isn't a Notion page", () => {
    expect(parseNotionPageId("")).toBeNull();
    expect(parseNotionPageId("https://example.com/3f47783b213581b69366f851e45bfe9c")).toBeNull();
    expect(parseNotionPageId("https://www.notion.so/Acme")).toBeNull();
  });
});

describe("Notion tasks adapter", () => {
  it("creates a To do task with the Ticket title, Client relation, and Notes", async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ json: { id: "task-page-1" } }));
    const notion = createNotionTasks(config, {
      fetchImpl,
      siteUrl: "https://www.kygrsolutions.com",
    });

    const created = await notion.createTask({
      ticket,
      triageSummary: "Client needs the contact form fixed.",
      clientPageId: "client-page-1",
    });

    expect(created).toEqual({ taskId: "task-page-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "https://api.notion.com/v1/pages",
      method: "POST",
      headers: { authorization: "Bearer secret_test", "notion-version": "2022-06-28" },
    });
    expect(calls[0].body).toEqual({
      parent: { database_id: config.tasksDatabaseId },
      properties: {
        Name: { title: [{ text: { content: "Contact form broken" } }] },
        Status: { select: { name: "To do" } },
        Client: { relation: [{ id: "client-page-1" }] },
        Notes: {
          rich_text: [
            {
              text: {
                content:
                  "Client needs the contact form fixed.\n\nTicket #12: https://www.kygrsolutions.com/admin/tickets/ticket-uuid-1",
              },
            },
          ],
        },
      },
    });
  });

  it("leaves the Client relation off when the client has no Notion link", async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ json: { id: "task-page-1" } }));
    const notion = createNotionTasks(config, { fetchImpl, siteUrl: "https://x.test" });

    await notion.createTask({ ticket, triageSummary: null, clientPageId: null });

    const body = calls[0].body as { properties: Record<string, unknown> };
    expect(body.properties.Client).toBeUndefined();
    expect(body.properties.Notes).toEqual({
      rich_text: [{ text: { content: "Ticket #12: https://x.test/admin/tickets/ticket-uuid-1" } }],
    });
  });

  it("sets and reads a task's Status", async () => {
    const { calls, fetchImpl } = fakeFetch((call) =>
      call.method === "GET"
        ? { json: { id: "task-page-1", properties: { Status: { select: { name: "Done" } } } } }
        : { json: { id: "task-page-1" } },
    );
    const notion = createNotionTasks(config, { fetchImpl, siteUrl: "https://x.test" });

    await notion.setTaskStatus("task-page-1", "To do");
    const status = await notion.getTaskStatus("task-page-1");

    expect(calls[0]).toMatchObject({
      url: "https://api.notion.com/v1/pages/task-page-1",
      method: "PATCH",
      body: { properties: { Status: { select: { name: "To do" } } } },
    });
    expect(status).toBe("Done");
  });

  it("reads an archived or deleted task as gone", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      json: { id: "task-page-1", in_trash: true, properties: { Status: { select: { name: "Done" } } } },
    }));
    const notion = createNotionTasks(config, { fetchImpl, siteUrl: "https://x.test" });

    expect(await notion.getTaskStatus("task-page-1")).toBeNull();
  });

  it("throws an error carrying only the status and code, never the response text", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      status: 400,
      json: {
        object: "error",
        code: "validation_error",
        message: "Name is invalid: Contact form broken",
      },
    }));
    const notion = createNotionTasks(config, { fetchImpl, siteUrl: "https://x.test" });

    const error = await notion
      .createTask({ ticket, triageSummary: null, clientPageId: null })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NotionApiError);
    expect(error).toMatchObject({ status: 400, code: "validation_error" });
    expect(JSON.stringify(error) + String(error)).not.toContain("Contact form broken");
  });

  it("does nothing when Notion sync is off", async () => {
    const notion = createNotionTasks(null);

    expect(await notion.createTask({ ticket, triageSummary: null, clientPageId: null })).toBeNull();
    expect(await notion.getTaskStatus("task-page-1")).toBeNull();
    await expect(notion.setTaskStatus("task-page-1", "To do")).resolves.toBeUndefined();
  });
});
