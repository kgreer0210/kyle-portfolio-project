import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmProfile } from "@/types/crm";

const mocks = vi.hoisted(() => ({
  admin: undefined as unknown,
  user: undefined as unknown,
  notify: vi.fn(async () => undefined),
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => mocks.admin,
  createServerSupabaseClient: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user } }) },
  }),
}));

vi.mock("@/lib/crm-notifications", () => ({
  sendInviteAcceptedNotification: mocks.notify,
}));

import { syncAuthenticatedProfile } from "@/lib/profile-sync";
import { getApiAuthContext, requireApiAdminUser } from "@/lib/api-auth";
import { getRouteAuthContext } from "@/lib/auth";
import { POST as postProfile } from "@/app/api/auth/profile/route";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const CREATED = "2026-10-01T12:00:00.123456+00:00";
const WRITTEN = "2027-01-02T19:07:32.827355+00:00";

/**
 * An in-memory `profiles` table behind the real supabase-js client. Status
 * codes and bodies match what PostgREST 14 answers for this table.
 */
let rows: CrmProfile[];
let writes: { method: string; body: Partial<CrmProfile> }[];
let failReads: boolean;
let failWrites: boolean;
/** Runs once, just before the next write lands: a concurrent request. */
let beforeWrite: (() => void) | null;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function duplicate(column: "id" | "email", value: string) {
  const constraint = column === "id" ? "profiles_pkey" : "profiles_email_key";
  return json(
    {
      code: "23505",
      details: `Key (${column})=(${value}) already exists.`,
      hint: null,
      message: `duplicate key value violates unique constraint "${constraint}"`,
    },
    409,
  );
}

const timeout = () =>
  json(
    {
      code: "57014",
      details: null,
      hint: null,
      message: "canceling statement due to statement timeout",
    },
    500,
  );

async function fakePostgrest(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);

  if (url.pathname.endsWith("/organization_members")) {
    return json([{ organization_id: "org-1", organizations: { name: "Acme" } }]);
  }
  if (!url.pathname.endsWith("/profiles")) throw new Error(`Unexpected ${url.pathname}`);

  const columns = (url.searchParams.get("select") ?? "*").split(",");
  const respond = (result: CrmProfile[], status = 200) => {
    const picked = result.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => columns.includes(key))),
    );
    if (!headers.get("accept")?.includes("vnd.pgrst.object")) return json(picked, status);
    if (picked.length === 1) return json(picked[0], status);
    return json(
      {
        code: "PGRST116",
        details: `The result contains ${picked.length} rows`,
        hint: null,
        message: "Cannot coerce the result to a single JSON object",
      },
      406,
    );
  };
  const matching = () =>
    rows.filter((row) =>
      [...url.searchParams].every(([key, filter]) => {
        if (key === "select") return true;
        if (!filter.startsWith("eq.")) throw new Error(`Unsupported filter ${key}`);
        return row[key as keyof CrmProfile] === filter.slice(3);
      }),
    );

  if (method === "GET") return failReads ? timeout() : respond(matching());

  const body = JSON.parse(String(init?.body)) as Partial<CrmProfile>;
  writes.push({ method, body });
  if (failWrites) return timeout();
  const race = beforeWrite;
  beforeWrite = null;
  race?.();

  if (method === "PATCH") {
    const targets = matching();
    for (const row of targets) Object.assign(row, body, { updated_at: WRITTEN });
    return respond(targets);
  }

  const prefer = headers.get("prefer") ?? "";
  const sameId = rows.find((row) => row.id === body.id);
  if (sameId && prefer.includes("resolution=merge-duplicates")) {
    Object.assign(sameId, body, { updated_at: WRITTEN });
    return respond([sameId]);
  }
  if (sameId && prefer.includes("resolution=ignore-duplicates")) return respond([], 201);
  if (sameId) return duplicate("id", sameId.id);
  const sameEmail = rows.find((row) => row.email === body.email);
  if (sameEmail) return duplicate("email", sameEmail.email);

  const created = { ...profile(), created_at: WRITTEN, updated_at: WRITTEN, ...body };
  rows.push(created);
  return respond([created], 201);
}

function profile(overrides: Partial<CrmProfile> = {}): CrmProfile {
  return {
    id: USER_ID,
    email: "jane@example.com",
    full_name: "Jane Doe",
    role: "client",
    status: "active",
    created_at: CREATED,
    updated_at: CREATED,
    ...overrides,
  };
}

function user(overrides: Partial<User> = {}): User {
  return {
    id: USER_ID,
    aud: "authenticated",
    email: "jane@example.com",
    app_metadata: {},
    user_metadata: {},
    created_at: CREATED,
    ...overrides,
  };
}

beforeEach(() => {
  rows = [];
  writes = [];
  failReads = false;
  failWrites = false;
  beforeWrite = null;
  mocks.notify.mockClear();
  mocks.user = user();
  const client: SupabaseClient = createClient("http://supabase.test", "test-key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fakePostgrest },
  });
  mocks.admin = client;
  vi.stubEnv("CRM_ADMIN_EMAILS", "kyle@example.com");
  vi.stubEnv("CONTACT_EMAIL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("syncAuthenticatedProfile", () => {
  it.each<Partial<CrmProfile>>([
    { role: "admin" },
    { status: "disabled" },
  ])("throws and writes nothing when the profile read fails (%o)", async (stored) => {
    rows = [profile(stored)];
    failReads = true;

    await expect(syncAuthenticatedProfile(user())).rejects.toThrow();

    expect(writes).toEqual([]);
    expect(rows).toEqual([profile(stored)]);
  });

  it.each(["admin", "client"] as const)(
    "returns an unchanged active %s profile without writing",
    async (role) => {
      rows = [profile({ role })];

      await expect(syncAuthenticatedProfile(user())).resolves.toEqual(profile({ role }));
      expect(writes).toEqual([]);
    },
  );

  it("creates a profile for a user who has none", async () => {
    await expect(syncAuthenticatedProfile(user({ email: "Kyle@Example.com" }))).resolves.toEqual(
      profile({
        email: "kyle@example.com",
        full_name: "kyle",
        role: "admin",
        created_at: WRITTEN,
        updated_at: WRITTEN,
      }),
    );
  });

  it("keeps the profile another request created after the read", async () => {
    beforeWrite = () => rows.push(profile({ role: "admin" }));

    await expect(syncAuthenticatedProfile(user())).resolves.toEqual(profile({ role: "admin" }));
    expect(rows).toEqual([profile({ role: "admin" })]);
  });

  it("fails without leaking the address when another profile holds the email", async () => {
    rows = [profile({ id: OTHER_ID, role: "admin" })];

    const error: unknown = await syncAuthenticatedProfile(user()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error)).not.toContain("jane@example.com");
    expect(rows).toEqual([profile({ id: OTHER_ID, role: "admin" })]);
  });

  it("writes only the fields that changed", async () => {
    rows = [profile({ role: "admin" })];

    const synced = await syncAuthenticatedProfile(
      user({ user_metadata: { full_name: "Jane Smith" } }),
    );

    expect(writes).toEqual([{ method: "PATCH", body: { full_name: "Jane Smith" } }]);
    expect(synced).toEqual(profile({ role: "admin", full_name: "Jane Smith", updated_at: WRITTEN }));
  });

  it("syncs a changed email and fills a missing name", async () => {
    rows = [profile({ email: "old@example.com", full_name: null })];

    await syncAuthenticatedProfile(user());

    expect(writes).toEqual([
      { method: "PATCH", body: { email: "jane@example.com", full_name: "jane" } },
    ]);
  });

  it("activates an invited client and notifies once", async () => {
    rows = [profile({ status: "invited" })];

    await expect(syncAuthenticatedProfile(user())).resolves.toMatchObject({ status: "active" });

    expect(writes).toEqual([{ method: "PATCH", body: { status: "active" } }]);
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith({
      organizationName: "Acme",
      clientEmail: "jane@example.com",
      clientName: "Jane Doe",
    });
  });

  it("leaves the notification to the request that won the activation", async () => {
    rows = [profile({ status: "invited" })];
    beforeWrite = () => {
      rows[0].status = "active";
    };

    await expect(syncAuthenticatedProfile(user())).resolves.toMatchObject({ status: "active" });
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("does not activate a profile disabled after the read", async () => {
    rows = [profile({ status: "invited" })];
    beforeWrite = () => {
      rows[0].status = "disabled";
    };

    await syncAuthenticatedProfile(user()).catch(() => undefined);

    expect(rows[0].status).toBe("disabled");
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("throws when a needed write fails", async () => {
    rows = [profile({ status: "invited" })];
    failWrites = true;

    await expect(syncAuthenticatedProfile(user())).rejects.toThrow();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});

describe("callers of syncAuthenticatedProfile", () => {
  it("refuse access when the profile read fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    rows = [profile({ role: "admin" })];
    failReads = true;

    await expect(getApiAuthContext()).rejects.toThrow();
    await expect(requireApiAdminUser()).rejects.toThrow();
    await expect(getRouteAuthContext()).rejects.toThrow();

    const response = await postProfile();
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Unable to load your CRM profile.",
    });
    expect(rows).toEqual([profile({ role: "admin" })]);
  });

  it("still admit an existing active admin", async () => {
    rows = [profile({ role: "admin" })];

    await expect(requireApiAdminUser()).resolves.toMatchObject({ profile: { role: "admin" } });
    await expect(getRouteAuthContext()).resolves.toMatchObject({ profile: { role: "admin" } });
    expect((await postProfile()).status).toBe(200);
  });
});
