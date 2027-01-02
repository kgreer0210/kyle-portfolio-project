import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

/**
 * Test double for the chat tables. A real supabase-js client talks to an
 * in-memory stand-in for PostgREST, which follows the triggers and functions
 * in 20270102195100_chat_digest_deliveries.sql
 * (supabase/tests/chat_digest_deliveries.test.sql checks those).
 */

type Row = Record<string, unknown>;

export interface FakeConversation extends Row {
  id: string;
  visitor_name: string | null;
  visitor_email: string | null;
  visitor_phone: string | null;
  turnstile_state: string | null;
  continued_from: string | null;
  started_at: string;
  ended_at: string | null;
  status: "active" | "completed" | "abandoned";
}

export interface FakeDigest extends Row {
  conversation_id: string;
  status: "open" | "pending" | "sent" | "not_configured" | "skipped" | "exhausted";
  attempts: number;
  next_attempt_at: string;
  lease_expires_at: string | null;
  scoring_done: boolean;
  scoring: Row | null;
  late_email_base: number | null;
  last_error: string | null;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const iso = (ms: number) => new Date(ms).toISOString();

export function createFakeChatDb() {
  const conversations: FakeConversation[] = [];
  const messages: Row[] = [];
  const digests: FakeDigest[] = [];
  /** "GET chat_messages", "PATCH chat_conversations", "rpc finalize_chat_conversation", ... */
  const failing = new Set<string>();
  /** Runs once before the named call, to stage a race. */
  const before = new Map<string, () => void>();

  const find = (id: unknown) => conversations.find((c) => c.id === id);
  const digestOf = (id: unknown) => digests.find((d) => d.conversation_id === id);
  const isOpen = (c: FakeConversation) => c.status === "active" && c.ended_at === null;
  const newDigest = (id: string): FakeDigest => {
    const row: FakeDigest = {
      conversation_id: id,
      status: "open",
      attempts: 0,
      next_attempt_at: iso(Date.now()),
      lease_expires_at: null,
      scoring_done: false,
      scoring: null,
      late_email_base: null,
      last_error: null,
    };
    digests.push(row);
    return row;
  };

  function addConversation(fields: Partial<FakeConversation> = {}, tracked = true) {
    const row: FakeConversation = {
      id: randomUUID(),
      visitor_name: null,
      visitor_email: null,
      visitor_phone: null,
      turnstile_state: null,
      continued_from: null,
      started_at: iso(Date.now()),
      ended_at: null,
      status: "active",
      ...fields,
    };
    conversations.push(row);
    if (tracked) newDigest(row.id);
    return row;
  }

  function addMessage(id: string, content: string, role = "user", at = iso(Date.now())) {
    messages.push({ id: randomUUID(), conversation_id: id, role, content, created_at: at });
  }

  function endConversation(id: string) {
    const c = find(id);
    if (c) Object.assign(c, { status: "completed", ended_at: iso(Date.now()) });
  }

  function finalize(c: FakeConversation, status: string, now: number, lease: number) {
    const hasUser = messages.some((m) => m.conversation_id === c.id && m.role === "user");
    c.status = hasUser && status !== "abandoned" ? "completed" : "abandoned";
    c.ended_at = iso(now);
    const d = digestOf(c.id) ?? newDigest(c.id);
    if (!hasUser) {
      d.status = "skipped";
      return null;
    }
    Object.assign(d, { status: "pending", attempts: 1, lease_expires_at: iso(now + lease * 1000) });
    return d;
  }

  const owned = (args: Row) =>
    digests.find(
      (d) =>
        d.conversation_id === args.p_conversation_id &&
        d.attempts === args.p_attempt &&
        d.status === "pending" &&
        d.lease_expires_at !== null,
    );

  const used = (d: FakeDigest) => d.attempts - (d.late_email_base ?? 0);

  const rpc: Record<string, (args: Row) => unknown> = {
    add_late_chat_email(args) {
      const now = Date.parse(String(args.p_now));
      const c = find(args.p_conversation_id);
      const d = digestOf(args.p_conversation_id);
      if (!args.p_visitor_email || !c || !d) return [];
      if (d.status === "open" || d.status === "skipped" || d.late_email_base !== null) return [];
      if (c.visitor_email || !c.ended_at) return [];
      if (Date.parse(c.ended_at) <= now - Number(args.p_window_seconds) * 1000) return [];
      c.visitor_email = String(args.p_visitor_email);
      Object.assign(d, {
        late_email_base: d.attempts,
        attempts: d.attempts + 1,
        status: "pending",
        last_error: null,
        next_attempt_at: iso(now),
        lease_expires_at: iso(now + Number(args.p_lease_seconds) * 1000),
      });
      return [d];
    },
    finalize_chat_conversation(args) {
      const c = find(args.p_conversation_id);
      if (!c) return { outcome: "not_found" };
      if (!isOpen(c)) return { outcome: "already_ended" };
      c.visitor_name = (args.p_visitor_name as string | null) ?? c.visitor_name;
      c.visitor_email = c.visitor_email ?? (args.p_visitor_email as string | null);
      const d = finalize(c, String(args.p_status), Date.parse(String(args.p_now)), Number(args.p_lease_seconds));
      return d ? { outcome: "claimed", attempt: d.attempts } : { outcome: "empty" };
    },
    claim_chat_digest(args) {
      const now = Date.parse(String(args.p_now));
      const max = Number(args.p_max_attempts);
      const lease = Number(args.p_lease_seconds);
      const free = (d: FakeDigest) =>
        d.status === "pending" && (d.lease_expires_at === null || Date.parse(d.lease_expires_at) <= now);
      for (const d of digests) {
        if (free(d) && used(d) >= max) Object.assign(d, { status: "exhausted", lease_expires_at: null });
      }
      const due = digests.find((d) => free(d) && Date.parse(d.next_attempt_at) <= now);
      if (due) {
        due.attempts += 1;
        due.lease_expires_at = iso(now + lease * 1000);
        return [due];
      }
      const cutoff = now - Number(args.p_idle_seconds) * 1000;
      for (const d of digests) {
        const c = find(d.conversation_id);
        if (d.status !== "open" || !c || !isOpen(c)) continue;
        const last = Math.max(
          Date.parse(c.started_at),
          ...messages.filter((m) => m.conversation_id === c.id).map((m) => Date.parse(String(m.created_at))),
        );
        if (last > cutoff) continue;
        const claimed = finalize(c, "completed", now, lease);
        if (claimed) return [claimed];
      }
      return [];
    },
    save_chat_digest_scoring(args) {
      const d = owned(args);
      if (!d || d.scoring_done) return false;
      d.scoring_done = true;
      d.scoring = (args.p_scoring as Row | null) ?? null;
      return true;
    },
    finish_chat_digest(args) {
      const d = owned(args);
      if (!d) return null;
      const result = String(args.p_result);
      if (result === "sent" || result === "not_configured") {
        d.status = result;
        d.last_error = null;
      } else {
        d.status = used(d) >= Number(args.p_max_attempts) ? "exhausted" : "pending";
        d.last_error = String(args.p_error);
      }
      d.lease_expires_at = null;
      d.next_attempt_at = iso(Date.parse(String(args.p_now)) + Number(args.p_retry_seconds) * 1000);
      return d.status;
    },
  };

  const matches = (row: Row, params: URLSearchParams) =>
    [...params].every(([key, value]) => {
      if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
      if (value === "is.null") return row[key] === null || row[key] === undefined;
      return true;
    });

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/rest/v1/", "");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const key = path.startsWith("rpc/") ? `rpc ${path.slice(4)}` : `${method} ${path}`;
    const hook = before.get(key);
    if (hook) {
      before.delete(key);
      hook();
    }
    if (failing.has(key)) {
      return json(
        { code: "XX000", message: "boom jane@example.com", details: "Failing row contains (jane@example.com)", hint: null },
        400,
      );
    }
    if (path.startsWith("rpc/")) return json(rpc[path.slice(4)](body));

    let rows: Row[];
    if (path === "chat_conversations") {
      if (method === "POST") {
        rows = find(body.id) ? [] : [addConversation(body)];
      } else {
        rows = conversations.filter((row) => matches(row, url.searchParams));
        if (method === "PATCH") rows.forEach((row) => Object.assign(row, body));
      }
    } else if (path === "chat_messages") {
      if (method === "POST") {
        const c = find(body.conversation_id);
        if (c && !isOpen(c)) {
          return json({ code: "KC409", message: "chat conversation has ended", details: null, hint: null }, 400);
        }
        addMessage(body.conversation_id, body.content, body.role);
        rows = [];
      } else {
        rows = messages.filter((row) => matches(row, url.searchParams));
      }
    } else {
      return json({ code: "PGRST205", message: "unknown table" }, 404);
    }
    const accept = new Headers(init?.headers).get("accept") ?? "";
    return accept.includes("vnd.pgrst.object") ? json(rows[0]) : json(rows);
  };

  const client = createClient("http://supabase.test", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fakeFetch },
  });

  return { client, conversations, messages, digests, failing, before, find, digestOf, addConversation, addMessage, endConversation };
}
