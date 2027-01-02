import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

/**
 * Test double for the database behind contact lead delivery. A real
 * supabase-js client talks to an in-memory stand-in for PostgREST, which
 * follows the functions in 20270102195000_contact_lead_deliveries.sql
 * (supabase/tests/contact_lead_deliveries.test.sql checks those).
 */

type ChannelStatus = "pending" | "sent" | "failed" | "not_configured";

export interface FakeDeliveryRow {
  id: string;
  lead_id: string;
  status: "pending" | "done" | "exhausted";
  attempts: number;
  next_attempt_at: string;
  lease_expires_at: string | null;
  qualification_done: boolean;
  qualification: Record<string, unknown> | null;
  email_status: ChannelStatus;
  email_error: string | null;
  email_sent_at: string | null;
  discord_status: ChannelStatus;
  discord_error: string | null;
  discord_sent_at: string | null;
  created_at: string;
  updated_at: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const iso = (ms: number) => new Date(ms).toISOString();

export function createFakeLeadDb() {
  const leads: Array<Record<string, unknown> & { id: string }> = [];
  const deliveries: FakeDeliveryRow[] = [];
  /** "POST contact_leads", "rpc claim_contact_lead_delivery", ... */
  const failing = new Set<string>();

  const settled = (row: FakeDeliveryRow) =>
    [row.email_status, row.discord_status].every(
      (status) => status === "sent" || status === "not_configured",
    );

  const owned = (args: Record<string, unknown>) =>
    deliveries.find(
      (row) =>
        row.id === args.p_delivery_id &&
        row.attempts === args.p_attempt &&
        row.status === "pending" &&
        row.lease_expires_at !== null,
    );

  const rpc: Record<string, (args: Record<string, unknown>) => unknown> = {
    claim_contact_lead_delivery(args) {
      const now = Date.parse(String(args.p_now));
      const max = Number(args.p_max_attempts);
      const free = (row: FakeDeliveryRow) =>
        row.status === "pending" &&
        (row.lease_expires_at === null || Date.parse(row.lease_expires_at) <= now);
      for (const row of deliveries) {
        if (free(row) && row.attempts >= max) {
          row.status = settled(row) ? "done" : "exhausted";
          row.lease_expires_at = null;
        }
      }
      const row = deliveries.find(
        (candidate) =>
          free(candidate) &&
          candidate.attempts < max &&
          (args.p_delivery_id
            ? candidate.id === args.p_delivery_id
            : Date.parse(candidate.next_attempt_at) <= now),
      );
      if (!row) return [];
      row.attempts += 1;
      row.lease_expires_at = iso(now + Number(args.p_lease_seconds) * 1000);
      row.updated_at = iso(now);
      return [row];
    },
    save_contact_lead_qualification(args) {
      const row = owned(args);
      if (!row || row.qualification_done) return false;
      row.qualification_done = true;
      row.qualification = (args.p_qualification as Record<string, unknown> | null) ?? null;
      return true;
    },
    record_contact_lead_channel(args) {
      const row = owned(args);
      if (!row) return false;
      const channel = args.p_channel === "email" ? "email" : "discord";
      const current = row[`${channel}_status`];
      if (current === "sent" || current === "not_configured") return false;
      row[`${channel}_status`] = args.p_status as ChannelStatus;
      row[`${channel}_error`] = (args.p_error as string | null) ?? null;
      row[`${channel}_sent_at`] = args.p_status === "sent" ? String(args.p_now) : null;
      return true;
    },
    finish_contact_lead_delivery(args) {
      const row = owned(args);
      if (!row) return null;
      const now = Date.parse(String(args.p_now));
      row.status = settled(row) ? "done" : row.attempts >= Number(args.p_max_attempts) ? "exhausted" : "pending";
      row.lease_expires_at = null;
      row.next_attempt_at = iso(now + Number(args.p_retry_seconds) * 1000);
      row.updated_at = iso(now);
      return row.status;
    },
  };

  const matches = (row: Record<string, unknown>, params: URLSearchParams) =>
    [...params].every(([key, value]) => {
      if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
      if (value.startsWith("gte.")) return Date.parse(String(row[key])) >= Date.parse(value.slice(4));
      return true;
    });

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/rest/v1/", "");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const key = path.startsWith("rpc/") ? `rpc ${path.slice(4)}` : `${method} ${path}`;
    if (failing.has(key)) {
      return json(
        { code: "XX000", message: "boom jane@example.com", details: "Failing row contains (jane@example.com)", hint: null },
        400,
      );
    }
    if (path.startsWith("rpc/")) return json(rpc[path.slice(4)](body));

    const table = (path === "contact_leads" ? leads : deliveries) as Array<Record<string, unknown>>;
    let rows: Array<Record<string, unknown>>;
    if (method === "POST") {
      const now = iso(Date.now());
      const row =
        path === "contact_leads"
          ? { id: randomUUID(), ...body }
          : {
              id: randomUUID(),
              status: "pending",
              attempts: 0,
              next_attempt_at: now,
              lease_expires_at: null,
              qualification_done: false,
              qualification: null,
              email_status: "pending",
              email_error: null,
              email_sent_at: null,
              discord_status: "pending",
              discord_error: null,
              discord_sent_at: null,
              created_at: now,
              updated_at: now,
              ...body,
            };
      table.push(row);
      rows = [row];
    } else {
      rows = table.filter((row) => matches(row, url.searchParams));
      if (method === "PATCH") rows.forEach((row) => Object.assign(row, body));
    }
    const accept = new Headers(init?.headers).get("accept") ?? "";
    return accept.includes("vnd.pgrst.object") ? json(rows[0]) : json(rows);
  };

  const client = createClient("http://supabase.test", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fakeFetch },
  });

  return { client, leads, deliveries, failing };
}
