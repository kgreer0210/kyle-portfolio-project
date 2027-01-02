import { createClient, type User } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmProfile, OrganizationMemberRole, OrganizationSummary, ProfileStatus } from "@/types/crm";

interface SentEmail {
  to: string[];
  subject: string;
  text: string;
}
type ResendResult =
  | { data: { id: string }; error: null }
  | { data: null; error: { name: string; message: string; statusCode: number } };

const mocks = vi.hoisted(() => ({
  admin: undefined as unknown,
  send: vi.fn<(email: SentEmail) => Promise<ResendResult>>(),
}));

vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => mocks.admin }));
vi.mock("@/lib/api-auth", () => ({
  requireApiAdminUser: async () => ({ user: { id: "admin" }, profile: { role: "admin" } }),
}));
vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return { emails: { send: mocks.send } };
  }),
}));

import { POST } from "@/app/api/admin/clients/[organizationId]/invite/route";
import { sendPortalAccessLinkEmail } from "@/lib/crm-notifications";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ORG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER = "c1111111-1111-4111-8111-111111111111";
const NEW_USER = "c2222222-2222-4222-8222-222222222222";
const EMAIL = "jane_doe@example.com";
const CREATED = "2026-10-01T12:00:00.123456+00:00";
const ACTION_LINK = "http://supabase.test/auth/v1/verify?token=synthetic&type=magiclink";

interface MemberRow {
  organization_id: string;
  user_id: string;
  role: OrganizationMemberRole;
  created_at: string;
}
type Row = Record<string, unknown>;

let organizations: OrganizationSummary[];
let authUsers: User[];
let profiles: CrmProfile[];
let members: MemberRow[];
/** Every email the client got, with the memberships stored at that moment. */
let delivered: Array<{ via: "invite" | "magiclink"; to: string; members: MemberRow[] }>;
let resendFails: boolean;
let inviteFails: boolean;
let fail: { table: string; method: string } | null;
/** Runs once, just before the next request it matches. */
let meanwhile: { matches: (method: string, path: string) => boolean; run: () => void } | null;

function organization(id: string, name: string): OrganizationSummary {
  return {
    id,
    name,
    slug: name.toLowerCase(),
    client_kind: "new",
    primary_contact_name: "Jane Doe",
    primary_contact_email: EMAIL,
    notes: null,
  };
}

function authUser(id: string, email: string, confirmed: boolean): User {
  return {
    id,
    aud: "authenticated",
    email,
    app_metadata: {},
    user_metadata: {},
    created_at: CREATED,
    ...(confirmed ? { email_confirmed_at: CREATED } : {}),
  };
}

function existingUser(status: ProfileStatus, orgs: string[] = [], email = EMAIL) {
  authUsers.push(authUser(USER, EMAIL, status !== "invited"));
  profiles.push({ id: USER, email, full_name: "Stored Name", role: "client", status });
  for (const id of orgs) {
    members.push({ organization_id: id, user_id: USER, role: "member", created_at: CREATED });
  }
}

function deliver(via: "invite" | "magiclink", to: string) {
  delivered.push({ via, to, members: members.map((row) => ({ ...row })) });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

const authError = (status: number, code: string, message: string) =>
  json({ code, message }, status, { "x-supabase-api-version": "2024-01-01" });
const dbError = () =>
  json({ code: "57014", details: "secret detail", hint: null, message: "secret message" }, 500);

function project(row: Row, select: string): Row {
  return Object.fromEntries(
    (select.match(/[a-z_]+(\([^)]*\))?/g) ?? []).map((column): [string, unknown] => {
      const [name, inner] = column.replace(")", "").split("(");
      return [name, inner ? project(row[name] as Row, inner) : row[name]];
    }),
  );
}

function ilike(pattern: string, value: string) {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") source += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else if (char === "%" || char === "*") source += ".*";
    else if (char === "_") source += ".";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i").test(value);
}

/** GoTrue: an invite is sent again to an unconfirmed user and refused for a confirmed one. */
function fakeAuth(path: string, body: { email?: string; type?: string }) {
  if (path.startsWith("/auth/v1/admin/users/")) {
    const found = authUsers.find((user) => path.endsWith(user.id));
    return found ? json(found) : authError(404, "user_not_found", "User not found");
  }
  const email = String(body.email).toLowerCase();
  let user = authUsers.find((candidate) => candidate.email === email);
  const create = () => {
    const created = authUser(NEW_USER, email, false);
    authUsers.push(created);
    return created;
  };

  if (path === "/auth/v1/invite") {
    if (user?.email_confirmed_at) {
      return authError(422, "email_exists", "A user with this email address has already been registered");
    }
    if (inviteFails) return authError(429, "over_email_send_rate_limit", "email rate limit exceeded");
    user ??= create();
    deliver("invite", email);
    return json(user);
  }
  if (path === "/auth/v1/admin/generate_link") {
    const type = user ? body.type : "signup";
    user ??= create();
    return json({
      ...user,
      action_link: ACTION_LINK,
      email_otp: "123456",
      hashed_token: "synthetic",
      verification_type: type,
      redirect_to: "https://example.test/auth/callback",
    });
  }
  throw new Error(`Unexpected ${path}`);
}

function rowsOf(table: string): Row[] {
  if (table === "profiles") return profiles as unknown as Row[];
  if (table === "organizations") return organizations as unknown as Row[];
  if (table === "organization_members") return members as unknown as Row[];
  throw new Error(`Unexpected table ${table}`);
}

function embed(table: string, row: Row): Row {
  if (table !== "organization_members") return row;
  return {
    ...row,
    profiles: profiles.find((profile) => profile.id === row.user_id),
    organizations: organizations.find((org) => org.id === row.organization_id),
  };
}

/** The functions in 20270102192006_atomic_invite_membership.sql, each one step. */
function fakeRpc(name: string, body: { p_user_id: string; p_organization_id: string; p_email: string }) {
  if (fail?.table === name) return dbError();
  if (name === "find_invite_profile_ids") {
    const ids = authUsers
      .filter((user) => user.email?.toLowerCase() === body.p_email.toLowerCase())
      .map((user) => user.id)
      .filter((id) => profiles.some((profile) => profile.id === id));
    return json(ids);
  }
  if (name === "save_invite_membership") {
    const profile = profiles.find((candidate) => candidate.id === body.p_user_id);
    if (!profile) return json({ code: "P0002", details: null, hint: null, message: "no profile" }, 500);
    if (profile.status === "disabled") return json(false);
    const held = members.filter((row) => row.user_id === profile.id);
    if (held.some((row) => row.organization_id === body.p_organization_id)) return json(true);
    if (held.length > 0) return json(false);
    members.push({ organization_id: body.p_organization_id, user_id: profile.id, role: "owner", created_at: CREATED });
    return json(true);
  }
  throw new Error(`Unexpected function ${name}`);
}

/** PostgREST and GoTrue answers behind the real supabase-js client. */
async function fakeSupabase(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (meanwhile?.matches(method, url.pathname)) {
    const { run } = meanwhile;
    meanwhile = null;
    run();
  }
  if (url.pathname.startsWith("/auth/v1/")) return fakeAuth(url.pathname, body);
  if (url.pathname.startsWith("/rest/v1/rpc/")) return fakeRpc(url.pathname.split("/").at(-1)!, body);

  const table = url.pathname.split("/").at(-1)!;
  const rows = rowsOf(table);
  if (fail?.table === table && fail.method === method) return dbError();

  let matched: Row[];
  if (method === "POST") {
    const keys = (url.searchParams.get("on_conflict") ?? "id").split(",");
    const prefer = headers.get("prefer") ?? "";
    const clash = rows.find((row) => keys.every((key) => row[key] === body[key]));
    if (clash && prefer.includes("ignore-duplicates")) matched = [];
    else if (clash && prefer.includes("merge-duplicates")) matched = [Object.assign(clash, body)];
    else if (clash || (table === "profiles" && rows.some((row) => row.email === body.email))) {
      return json({ code: "23505", details: null, hint: null, message: "duplicate key" }, 409);
    } else if (table === "organization_members" && !profiles.some((p) => p.id === body.user_id)) {
      return json({ code: "23503", details: null, hint: null, message: "foreign key" }, 409);
    } else {
      const row = { created_at: CREATED, ...body };
      rows.push(row);
      matched = [row];
    }
  } else {
    matched = rows.filter((row) =>
      [...url.searchParams].every(([key, filter]) => {
        if (["select", "order", "limit", "columns"].includes(key)) return true;
        if (filter.startsWith("eq.")) return String(row[key]) === filter.slice(3);
        if (filter.startsWith("ilike.")) return ilike(filter.slice(6), String(row[key]));
        throw new Error(`Unexpected filter ${key}=${filter}`);
      }),
    );
    if (method === "PATCH") for (const row of matched) Object.assign(row, body);
  }

  const select = url.searchParams.get("select");
  if (!select) return new Response(null, { status: 201 });
  const result = matched.map((row) => project(embed(table, row), select));
  if (!headers.get("accept")?.includes("vnd.pgrst.object")) return json(result);
  if (result.length === 1) return json(result[0]);
  return json({ code: "PGRST116", details: null, hint: null, message: "no rows" }, 406);
}

async function invite(organizationId = ORG) {
  const response = await POST(
    new NextRequest(`https://example.test/api/admin/clients/${organizationId}/invite`, { method: "POST" }),
    { params: Promise.resolve({ organizationId }) },
  );
  return { status: response.status, body: (await response.json()) as { method?: string; error?: string } };
}

const memberships = (rows = members) => rows.map((row) => row.organization_id);

beforeEach(() => {
  organizations = [organization(ORG, "Acme"), organization(OTHER_ORG, "Globex")];
  authUsers = [];
  profiles = [];
  members = [];
  delivered = [];
  resendFails = false;
  inviteFails = false;
  fail = null;
  meanwhile = null;
  mocks.admin = createClient("http://supabase.test", "test-key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fakeSupabase },
  });
  mocks.send.mockImplementation(async (email) => {
    if (resendFails) {
      return { data: null, error: { name: "validation_error", message: `secret ${email.to[0]}`, statusCode: 422 } };
    }
    if (email.text.includes(ACTION_LINK)) deliver("magiclink", email.to[0]);
    return { data: { id: "email-1" }, error: null };
  });
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("CONTACT_EMAIL", "kyle@example.com");
  vi.stubEnv("CRM_ADMIN_EMAILS", "");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  mocks.send.mockReset();
});

describe("sendPortalAccessLinkEmail", () => {
  const args = { to: EMAIL, clientName: "Jane", organizationName: "Acme", actionLink: ACTION_LINK };

  it("throws when Resend refuses the email", async () => {
    resendFails = true;
    await expect(sendPortalAccessLinkEmail(args)).rejects.toThrow();
  });

  it("throws when email isn't configured", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(sendPortalAccessLinkEmail(args)).rejects.toThrow();
  });
});

describe("POST client invite", () => {
  it("invites a brand-new user and saves their profile and membership", async () => {
    organizations[0].primary_contact_email = " Jane_Doe@Example.com ";

    expect(await invite()).toEqual({ status: 200, body: { ok: true, method: "invite" } });
    expect(delivered.map((mail) => [mail.via, mail.to])).toEqual([["invite", EMAIL]]);
    expect(profiles).toMatchObject([{ id: NEW_USER, email: EMAIL, role: "client", status: "invited" }]);
    expect(members).toMatchObject([{ organization_id: ORG, user_id: NEW_USER, role: "owner" }]);
  });

  it("leaves a failed first invite retryable", async () => {
    inviteFails = true;
    const failed = await invite();
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(failed.body.error).toBeTruthy();
    expect(members).toEqual([]);

    inviteFails = false;
    expect((await invite()).status).toBe(200);
    expect(memberships()).toEqual([ORG]);
  });

  it("reports a failed access email and lets the admin retry", async () => {
    existingUser("active");
    resendFails = true;

    const failed = await invite();
    expect(failed.status).toBe(502);
    expect(failed.body.error).toMatch(/email.*try again/i);
    expect(failed.body.error).not.toContain("secret");
    // Only the access email was tried: no "invite sent" notice to the admin.
    expect(mocks.send).toHaveBeenCalledOnce();

    resendFails = false;
    expect(await invite()).toEqual({ status: 200, body: { ok: true, method: "magiclink" } });
    expect(memberships()).toEqual([ORG]);
    expect(delivered).toHaveLength(1);
  });

  it.each<[string, () => void]>([
    ["an active profile", () => existingUser("active")],
    ["an unaccepted profile", () => existingUser("invited")],
    ["a confirmed account with no profile", () => authUsers.push(authUser(USER, EMAIL, true))],
  ])("saves the membership of %s before emailing", async (_name, seed) => {
    seed();
    expect((await invite()).status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(memberships(delivered[0].members)).toEqual([ORG]);
  });

  it.each<ProfileStatus>(["active", "invited"])("refuses a new invite for %s members of another client", async (status) => {
    existingUser(status, [OTHER_ORG], "Jane_Doe@Example.com");

    const refused = await invite();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("another client");
    expect(refused.body.error).toContain("Globex");
    expect(delivered).toEqual([]);
    expect(memberships()).toEqual([OTHER_ORG]);
  });

  it("checks the account's own memberships when its stored email is out of date", async () => {
    existingUser("active", [OTHER_ORG], "old@example.com");

    expect((await invite()).status).toBe(409);
    expect(delivered).toEqual([]);
    expect(memberships()).toEqual([OTHER_ORG]);
  });

  it("resends for a client the person already belongs to, even with other memberships", async () => {
    existingUser("active", [OTHER_ORG, ORG]);
    const before = structuredClone({ profiles, members });

    expect((await invite()).status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect({ profiles, members }).toEqual(before);
  });

  it.each<[string, boolean]>([
    ["accepted", true],
    ["unaccepted", false],
  ])("refuses a disabled profile with an %s invite", async (_name, confirmed) => {
    existingUser("disabled", [ORG]);
    authUsers = [authUser(USER, EMAIL, confirmed)];

    const refused = await invite();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("Restore access");
    expect(refused.body.error).toContain("People tab");
    expect(delivered).toEqual([]);
    expect(profiles[0].status).toBe("disabled");
  });

  it("refuses a disabled profile that belongs to another client", async () => {
    existingUser("disabled", [OTHER_ORG]);

    const refused = await invite();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("Restore access");
    expect(refused.body.error).toContain("Globex");
    expect(delivered).toEqual([]);
    expect(memberships()).toEqual([OTHER_ORG]);
  });

  it("keeps an active profile active when adding its first membership", async () => {
    existingUser("active");
    expect((await invite()).status).toBe(200);
    expect(profiles).toMatchObject([{ status: "active", full_name: "Stored Name" }]);
  });

  it("doesn't mistake a similar address for the same person", async () => {
    authUsers.push(authUser(USER, "janexdoe@example.com", true));
    profiles.push({ id: USER, email: "janexdoe@example.com", full_name: null, role: "client", status: "disabled" });
    members.push({ organization_id: OTHER_ORG, user_id: USER, role: "owner", created_at: CREATED });

    expect((await invite()).status).toBe(200);
    expect(delivered.map((mail) => mail.to)).toEqual([EMAIL]);
  });

  it.each([
    ["profiles", "GET"],
    ["organization_members", "GET"],
    ["save_invite_membership", "POST"],
  ])("sends nothing when %s %s fails", async (table, method) => {
    existingUser("active");
    fail = { table, method };

    const failed = await invite();
    expect(failed.status).toBe(500);
    expect(failed.body.error).not.toContain("secret");
    expect(delivered).toEqual([]);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("secret");
  });

  const isSave = (method: string, path: string) =>
    method === "POST" && (path.endsWith("/organization_members") || path.endsWith("/rpc/save_invite_membership"));
  const joinOther = (userId: string) => {
    members.push({ organization_id: OTHER_ORG, user_id: userId, role: "owner", created_at: CREATED });
  };

  it.each<[string, () => void]>([
    ["an existing profile", () => existingUser("active")],
    ["a confirmed account with no profile", () => authUsers.push(authUser(USER, EMAIL, true))],
  ])("adds %s to only one client when two invites overlap", async (_name, seed) => {
    seed();
    const results = await Promise.all([invite(ORG), invite(OTHER_ORG)]);

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(members).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    const winner = organizations.find((org) => org.id === members[0].organization_id)!;
    expect(results.find((result) => result.status === 409)?.body.error).toContain(winner.name);
  });

  it("sends nothing when access is revoked while the invite is being saved", async () => {
    existingUser("active");
    meanwhile = {
      matches: isSave,
      run: () => {
        profiles[0].status = "disabled";
      },
    };

    const refused = await invite();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("Restore access");
    expect(delivered).toEqual([]);
    expect(members).toEqual([]);
  });

  it.each<[ProfileStatus, string, string]>([
    ["invited", OTHER_ORG, "Globex"],
    ["disabled", ORG, "Restore access"],
  ])("refuses an unaccepted %s account whose stored email is out of date before emailing", async (status, org, text) => {
    existingUser(status, [org], "old@example.com");
    authUsers = [authUser(USER, EMAIL, false)];

    const refused = await invite();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain(text);
    expect(refused.body.error).toMatch(/no invite was sent/i);
    expect(delivered).toEqual([]);
    expect(memberships()).toEqual([org]);
  });

  it("saves the membership first for an unaccepted account whose stored email is out of date", async () => {
    existingUser("invited", [], "old@example.com");

    expect(await invite()).toEqual({ status: 200, body: { ok: true, method: "invite" } });
    expect(memberships(delivered[0].members)).toEqual([ORG]);
  });

  it.each<[string, () => void, string]>([
    ["joined another client", () => joinOther(NEW_USER), "Globex"],
    ["was disabled", () => {
      profiles[0].status = "disabled";
    }, "Restore access"],
    ["joined another client and was disabled", () => {
      joinOther(NEW_USER);
      profiles[0].status = "disabled";
    }, "Restore access"],
  ])("says the email went out when a new account %s during its first invite", async (_name, run, text) => {
    meanwhile = { matches: isSave, run };

    const refused = await invite();
    expect(delivered).toHaveLength(1);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain(text);
    expect(refused.body.error).toMatch(/invite email was sent/i);
    expect(refused.body.error).not.toMatch(/no invite was sent/i);
    expect(memberships()).not.toContain(ORG);
  });

  it("sends nothing when the account for an unknown address can't be looked up", async () => {
    fail = { table: "find_invite_profile_ids", method: "POST" };

    expect((await invite()).status).toBe(500);
    expect(delivered).toEqual([]);
  });

  it("sends nothing to an existing account when its profile can't be saved", async () => {
    authUsers.push(authUser(USER, EMAIL, true));
    fail = { table: "profiles", method: "POST" };

    expect((await invite()).status).toBe(500);
    expect(delivered).toEqual([]);
  });
});
