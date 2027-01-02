import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmProfile, OrganizationMemberRole } from "@/types/crm";

const mocks = vi.hoisted(() => ({
  admin: undefined as unknown,
  session: undefined as unknown,
  adminClients: 0,
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => {
    mocks.adminClients += 1;
    return mocks.admin;
  },
  createServerSupabaseClient: async () => mocks.session,
}));
vi.mock("@/lib/crm-notifications", () => ({
  sendInviteAcceptedNotification: async () => undefined,
}));

import { PATCH } from "@/app/api/admin/clients/[organizationId]/members/[userId]/route";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ORG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN = "a1111111-1111-4111-8111-111111111111";
const OTHER_ADMIN = "a2222222-2222-4222-8222-222222222222";
const MEMBER = "c1111111-1111-4111-8111-111111111111";
const OUTSIDER = "c2222222-2222-4222-8222-222222222222";
const CREATED = "2026-10-01T12:00:00.123456+00:00";

interface MemberRow {
  organization_id: string;
  user_id: string;
  role: OrganizationMemberRole;
}

let profiles: CrmProfile[];
let members: MemberRow[];
let signedIn: string | null;
let lastSignIn: string | undefined;
let writes: Array<{ table: string; method: string; body: unknown }>;
let fail: { table: string; method: string } | null;
let beforeWrite: (() => void) | null;

function profile(id: string, role: CrmProfile["role"], status: CrmProfile["status"] = "active"): CrmProfile {
  return { id, email: `${id}@example.com`, full_name: id, role, status, created_at: CREATED, updated_at: CREATED };
}

const stored = (id: string) => profiles.find((row) => row.id === id)!;

function authUser(id: string): User {
  return {
    id,
    aud: "authenticated",
    email: `${id}@example.com`,
    app_metadata: {},
    user_metadata: { full_name: id },
    created_at: CREATED,
    ...(lastSignIn ? { last_sign_in_at: lastSignIn } : {}),
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const dbError = () =>
  json({ code: "57014", details: "secret detail", hint: null, message: "secret message" }, 500);

/** Split a PostgREST select list on its top-level commas. */
function columns(select: string) {
  return select.match(/[a-z_]+(\([^)]*\))?/g) ?? [];
}

function project(row: Record<string, unknown>, select: string): Record<string, unknown> {
  return Object.fromEntries(
    columns(select).map((column): [string, unknown] => {
      const [name, inner] = column.replace(")", "").split("(");
      return [name, inner ? project(row[name] as Record<string, unknown>, inner) : row[name]];
    }),
  );
}

/** PostgREST and GoTrue answers behind the real supabase-js client. */
async function fakeSupabase(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const table = url.pathname.split("/").at(-1)!;

  if (url.pathname.startsWith("/auth/v1/admin/users/")) {
    if (fail?.table === "auth") return json({ code: 500, msg: "secret message" }, 500);
    return json(authUser(table));
  }

  const rows: Array<Record<string, unknown>> | undefined =
    table === "profiles"
      ? (profiles as unknown as Array<Record<string, unknown>>)
      : table === "organization_members"
        ? members.map((row) => ({ ...row, profiles: stored(row.user_id) }))
        : undefined;
  if (!rows) throw new Error(`Unexpected ${url.pathname}`);
  if (fail?.table === table && fail.method === method) return dbError();

  if (method !== "GET") {
    writes.push({ table, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    beforeWrite?.();
  }

  const matched = rows.filter((row) =>
    [...url.searchParams].every(([key, filter]) => {
      if (["select", "order", "limit", "columns"].includes(key)) return true;
      if (!filter.startsWith("eq.")) throw new Error(`Unexpected filter ${key}=${filter}`);
      return String(row[key]) === filter.slice(3).toLowerCase();
    }),
  );
  if (method === "PATCH") {
    for (const row of matched) Object.assign(row, JSON.parse(String(init?.body)));
  }

  const select = url.searchParams.get("select");
  if (!select) return new Response(null, { status: 204 });
  const result = matched.map((row) => project(row, select));
  if (!headers.get("accept")?.includes("vnd.pgrst.object")) return json(result);
  if (result.length === 1) return json(result[0]);
  return json({ code: "PGRST116", details: null, hint: null, message: "no rows" }, 406);
}

function client(): SupabaseClient {
  return createClient("http://supabase.test", "test-key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fakeSupabase },
  });
}

function send(userId: string, body: unknown, organizationId = ORG) {
  const request = new NextRequest(
    `https://example.test/api/admin/clients/${organizationId}/members/${userId}`,
    { method: "PATCH", body: typeof body === "string" ? body : JSON.stringify(body) },
  );
  return PATCH(request, { params: Promise.resolve({ organizationId, userId }) });
}

const revoke = (userId = MEMBER) => send(userId, { action: "revoke" });
const restore = (userId = MEMBER) => send(userId, { action: "restore" });

beforeEach(() => {
  profiles = [
    profile(ADMIN, "admin"),
    profile(OTHER_ADMIN, "admin"),
    profile(MEMBER, "client"),
    profile(OUTSIDER, "client"),
  ];
  members = [
    { organization_id: ORG, user_id: MEMBER, role: "owner" },
    { organization_id: ORG, user_id: ADMIN, role: "member" },
    { organization_id: ORG, user_id: OTHER_ADMIN, role: "member" },
    { organization_id: OTHER_ORG, user_id: OUTSIDER, role: "owner" },
  ];
  signedIn = ADMIN;
  lastSignIn = CREATED;
  writes = [];
  fail = null;
  beforeWrite = null;
  mocks.adminClients = 0;
  mocks.admin = client();
  const session = client();
  vi.spyOn(session.auth, "getUser").mockImplementation((async () => ({
    data: { user: signedIn ? authUser(signedIn) : null },
    error: null,
  })) as unknown as typeof session.auth.getUser);
  mocks.session = session;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PATCH member access", () => {
  it("is admin-only", async () => {
    signedIn = null;
    expect((await revoke()).status).toBe(401);
    signedIn = MEMBER;
    expect((await revoke()).status).toBe(403);
    expect((await restore()).status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("validates IDs and body before any query", async () => {
    // The auth check itself syncs the caller's profile with one client.
    await send("nope", { action: "revoke" });
    const perAuth = mocks.adminClients;
    mocks.adminClients = 0;

    const responses = [
      await send(MEMBER, { action: "revoke" }, "nope"),
      await send("nope", { action: "revoke" }),
      await send(MEMBER, "{not json"),
      await send(MEMBER, {}),
      await send(MEMBER, { action: "delete" }),
      await send(MEMBER, { status: "disabled" }),
    ];
    expect(responses.map((response) => response.status)).toEqual([400, 400, 400, 400, 400, 400]);
    expect(mocks.adminClients).toBe(perAuth * responses.length);
  });

  it.each(["active", "invited"] as const)("disables an %s member and keeps the membership", async (status) => {
    stored(MEMBER).status = status;
    const before = structuredClone(members);

    const response = await revoke();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "disabled" });
    expect(stored(MEMBER).status).toBe("disabled");
    expect(writes).toEqual([{ table: "profiles", method: "PATCH", body: { status: "disabled" } }]);
    expect(members).toEqual(before);
  });

  it("still revokes when the member accepts their invite meanwhile", async () => {
    stored(MEMBER).status = "invited";
    beforeWrite = () => {
      stored(MEMBER).status = "active";
    };
    expect((await revoke()).status).toBe(200);
    expect(stored(MEMBER).status).toBe("disabled");
  });

  it("restores a member who has signed in before as active", async () => {
    stored(MEMBER).status = "disabled";
    const response = await restore();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "active" });
    expect(stored(MEMBER).status).toBe("active");
  });

  it("restores a member who never signed in as invited", async () => {
    stored(MEMBER).status = "disabled";
    lastSignIn = undefined;
    const response = await restore();
    expect(await response.json()).toEqual({ status: "invited" });
    expect(stored(MEMBER).status).toBe("invited");
  });

  it("changes nothing when the member already has that access", async () => {
    stored(MEMBER).status = "invited";
    expect(await (await restore()).json()).toEqual({ status: "invited" });
    stored(MEMBER).status = "disabled";
    expect(await (await revoke()).json()).toEqual({ status: "disabled" });
    expect(writes).toEqual([]);
  });

  it("refuses a user who isn't a member of that client", async () => {
    expect((await revoke(OUTSIDER)).status).toBe(404);
    stored(OUTSIDER).status = "disabled";
    expect((await restore(OUTSIDER)).status).toBe(404);
    expect(writes).toEqual([]);
  });

  it("refuses to revoke oneself, whatever the ID's case", async () => {
    expect((await revoke(ADMIN)).status).toBe(403);
    expect((await revoke(ADMIN.toUpperCase())).status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("refuses to change another admin's access", async () => {
    expect((await revoke(OTHER_ADMIN)).status).toBe(403);
    stored(OTHER_ADMIN).status = "disabled";
    expect((await restore(OTHER_ADMIN)).status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("doesn't write when the profile changed meanwhile", async () => {
    beforeWrite = () => {
      stored(MEMBER).role = "admin";
    };
    expect((await revoke()).status).toBe(409);
    expect(stored(MEMBER).status).toBe("active");
  });

  it.each([
    { table: "organization_members", method: "GET", action: "revoke" },
    { table: "profiles", method: "PATCH", action: "revoke" },
    { table: "auth", method: "GET", action: "restore" },
  ])("answers 500 and logs no details when $method $table fails", async ({ table, method, action }) => {
    if (action === "restore") stored(MEMBER).status = "disabled";
    const before = stored(MEMBER).status;
    fail = { table, method };

    const response = await send(MEMBER, { action });

    expect(response.status).toBe(500);
    expect(stored(MEMBER).status).toBe(before);
    expect(console.error).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("secret");
    expect(await response.text()).not.toContain("secret");
  });
});
