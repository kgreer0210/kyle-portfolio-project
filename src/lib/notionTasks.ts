/**
 * The ticket desk's Notion adapter: tasks in the KYGR Solutions HQ Tasks
 * database (ADR-0001). Plain `fetch` against the Notion REST API.
 *
 * Server-only: reads NOTION_API_TOKEN. Never import from client components.
 * Errors carry only the HTTP status and Notion's error code, never response
 * text, which can echo Ticket content.
 */
import type { NotionTasks, NotionTaskStatus } from "@/lib/ticketDesk/ports";

const notionApi = "https://api.notion.com/v1";
const notionVersion = "2022-06-28";
/** Notion's limit for one rich text or title item. */
const maxTextLength = 2000;

export interface NotionConfig {
  token: string;
  /** The HQ Tasks database ID. */
  tasksDatabaseId: string;
}

/** Notion sync is off (null) unless both the token and the Tasks database are set. */
export function getNotionConfig(
  env: Record<string, string | undefined> = process.env,
): NotionConfig | null {
  const token = env.NOTION_API_TOKEN?.trim();
  const tasksDatabaseId = env.NOTION_TASKS_DATABASE_ID?.trim();
  if (!token || !tasksDatabaseId) return null;
  return { token, tasksDatabaseId };
}

export class NotionApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null) {
    super(`Notion API error ${status}${code ? ` (${code})` : ""}`);
    this.name = "NotionApiError";
    this.status = status;
    this.code = code;
  }
}

const notionHosts = new Set(["notion.so", "www.notion.so", "app.notion.com", "notion.site"]);

function isNotionHost(hostname: string) {
  return notionHosts.has(hostname) || hostname.endsWith(".notion.site");
}

function dashed(hex: string) {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The page ID in a Notion page link (or a bare page ID), dashed; null when
 * the input isn't a Notion page.
 */
export function parseNotionPageId(input: string): string | null {
  const value = input.trim();
  if (!value) return null;

  const bare = value.replace(/-/g, "");
  if (/^[0-9a-f]{32}$/i.test(bare)) return dashed(bare);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !isNotionHost(url.hostname)) return null;
  const lastSegment = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  const match = /([0-9a-f]{32})$/i.exec(lastSegment.replace(/-/g, ""));
  return match ? dashed(match[1]) : null;
}

function text(content: string) {
  return [{ text: { content: content.slice(0, maxTextLength) } }];
}

function statusProperty(status: NotionTaskStatus) {
  return { select: { name: status } };
}

interface NotionTasksOptions {
  fetchImpl?: typeof fetch;
  /** Base URL for the admin Ticket link in the task's Notes. */
  siteUrl?: string;
}

/** The Notion adapter, or a no-op one when sync is off (config null). */
/** How long one Notion call may take before it counts as failed. */
export const NOTION_REQUEST_TIMEOUT_MS = 20_000;

export function createNotionTasks(
  config: NotionConfig | null,
  { fetchImpl = fetch, siteUrl = "" }: NotionTasksOptions = {},
): NotionTasks {
  if (!config) {
    return {
      async createTask() {
        return null;
      },
      async setTaskStatus() {},
      async getTaskStatus() {
        return null;
      },
    };
  }

  async function request(path: string, method: string, body?: unknown) {
    const response = await fetchImpl(`${notionApi}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config!.token}`,
        "Notion-Version": notionVersion,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      // Bounded far inside the 10-minute reset claim lease, so a holder's
      // PATCH can't land after its claim was taken over.
      signal: AbortSignal.timeout(NOTION_REQUEST_TIMEOUT_MS),
    });
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) {
      const code = typeof payload?.code === "string" ? payload.code : null;
      throw new NotionApiError(response.status, code);
    }
    return payload ?? {};
  }

  return {
    async createTask({ ticket, triageSummary, clientPageId }) {
      const base = siteUrl.replace(/\/+$/, "");
      const ticketLink = `Ticket #${ticket.number}: ${base}/admin/tickets/${ticket.id}`;
      const notes = triageSummary ? `${triageSummary}\n\n${ticketLink}` : ticketLink;
      const properties: Record<string, unknown> = {
        Name: { title: text(ticket.title) },
        Status: statusProperty("To do"),
        ...(clientPageId ? { Client: { relation: [{ id: clientPageId }] } } : {}),
        // Keep the link even if a long summary has to be cut.
        Notes: {
          rich_text: text(
            notes.length > maxTextLength
              ? `${notes.slice(0, maxTextLength - ticketLink.length - 3)}…\n\n${ticketLink}`
              : notes,
          ),
        },
      };
      const page = await request("/pages", "POST", {
        parent: { database_id: config.tasksDatabaseId },
        properties,
      });
      if (typeof page.id !== "string") throw new NotionApiError(500, "missing_page_id");
      return { taskId: page.id };
    },

    async setTaskStatus(taskId, status) {
      await request(`/pages/${encodeURIComponent(taskId)}`, "PATCH", {
        properties: { Status: statusProperty(status) },
      });
    },

    async getTaskStatus(taskId) {
      const page = await request(`/pages/${encodeURIComponent(taskId)}`, "GET");
      if (page.archived === true || page.in_trash === true) return null;
      const status = (page.properties as { Status?: { select?: { name?: unknown } | null } } | undefined)
        ?.Status?.select?.name;
      return typeof status === "string" ? status : null;
    },
  };
}
