import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmProfile, OrganizationMembership, ProfileRole, ProfileStatus } from "@/types/crm";

const mocks = vi.hoisted(() => ({
  client: undefined as unknown,
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => mocks.client,
  createServerSupabaseClient: async () => mocks.client,
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminSupabaseClient: () => mocks.client }));
vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => mocks.client,
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: () => mocks.client }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));
vi.mock("@/lib/crm-notifications", () => ({
  sendInviteAcceptedNotification: async () => undefined,
}));
vi.mock("@/lib/webauthn/challenge-cookie", () => ({
  consumeChallengeCookie: async () => "challenge",
  clearChallengeCookie: (response: NextResponse) => {
    response.cookies.set("challenge", "", { maxAge: 0 });
  },
  setChallengeCookie: () => undefined,
}));
vi.mock("@simplewebauthn/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/server")>()),
  verifyAuthenticationResponse: async () => ({
    verified: true,
    authenticationInfo: {
      credentialID: "cred-1",
      newCounter: 1,
      userVerified: true,
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
      origin: "https://example.test",
      rpID: "example.test",
    },
  }),
}));

import {
  getApiAuthContext,
  requireApiAdminUser,
  requireApiAuthenticatedUser,
  requireApiClientUser,
} from "@/lib/api-auth";
import {
  getRouteAuthContext,
  requireAdminUser,
  requireAuthenticatedUser,
  requireClientUser,
} from "@/lib/auth";
import { POST as postProfile } from "@/app/api/auth/profile/route";
import { POST as verifyPasskey } from "@/app/api/auth/passkey/authenticate/verify/route";
import { POST as registerOptions } from "@/app/api/auth/passkey/register/options/route";
import { POST as registerVerify } from "@/app/api/auth/passkey/register/verify/route";
import { GET as listCredentials } from "@/app/api/auth/passkey/credentials/route";
import {
  DELETE as deleteCredential,
  PATCH as renameCredential,
} from "@/app/api/auth/passkey/credentials/[id]/route";
import { middleware } from "../../../middleware";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const CREATED = "2026-10-01T12:00:00.123456+00:00";
const ORIGIN = "https://example.test";

let user: User;
let stored: CrmProfile | null;
let failProfileReads: boolean;
let profileWrites: Partial<CrmProfile>[];
let authCalls: string[];

const membership: OrganizationMembership = {
  organization_id: "22222222-2222-4222-8222-222222222222",
  role: "owner",
  organizations: null,
};

function profile(role: ProfileRole, status: ProfileStatus): CrmProfile {
  return {
    id: USER_ID,
    email: "jane@example.com",
    full_name: "Jane Doe",
    role,
    status,
    created_at: CREATED,
    updated_at: CREATED,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function base64url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** PostgREST and GoTrue answers behind the real supabase-js client. */
async function fakeSupabase(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);

  if (url.pathname.startsWith("/auth/v1/")) {
    const path = url.pathname.slice("/auth/v1/".length);
    authCalls.push(path);
    if (path === `admin/users/${USER_ID}`) return json(user);
    if (path === "admin/generate_link") {
      return json({
        ...user,
        action_link: "http://supabase.test/auth/v1/verify",
        email_otp: "123456",
        hashed_token: "hashed",
        redirect_to: ORIGIN,
        verification_type: "magiclink",
      });
    }
    if (path === "verify") {
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      return json({
        access_token: `${base64url({ alg: "HS256" })}.${base64url({ sub: USER_ID, exp: expiresAt })}.sig`,
        token_type: "bearer",
        expires_in: 3600,
        expires_at: expiresAt,
        refresh_token: "refresh",
        user,
      });
    }
    throw new Error(`Unexpected auth call ${path}`);
  }

  const respond = (rows: object[]) => {
    if (!headers.get("accept")?.includes("vnd.pgrst.object")) return json(rows);
    if (rows.length === 1) return json(rows[0]);
    return json(
      {
        code: "PGRST116",
        details: `The result contains ${rows.length} rows`,
        hint: null,
        message: "Cannot coerce the result to a single JSON object",
      },
      406,
    );
  };

  const table = url.pathname.split("/").at(-1);
  if (table === "organization_members") return respond([membership]);
  if (table === "credentials") {
    if (method === "PATCH") return new Response(null, { status: 204 });
    return respond([
      { id: "row-1", user_id: USER_ID, credential_id: "cred-1", public_key: "AAAA", counter: 0, transports: null },
    ]);
  }
  if (table !== "profiles") throw new Error(`Unexpected ${url.pathname}`);

  if (method === "PATCH") {
    const body = JSON.parse(String(init?.body)) as Partial<CrmProfile>;
    profileWrites.push(body);
    if (stored) Object.assign(stored, body);
  } else if (failProfileReads) {
    return json(
      { code: "57014", details: null, hint: null, message: "canceling statement due to statement timeout" },
      500,
    );
  }
  const columns = (url.searchParams.get("select") ?? "").split(",");
  return respond(
    stored ? [Object.fromEntries(Object.entries(stored).filter(([key]) => columns.includes(key)))] : [],
  );
}

function post(path: string, body: unknown = {}) {
  return new NextRequest(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body) });
}

const signInWithPasskey = () =>
  verifyPasskey(post("/api/auth/passkey/authenticate/verify", { id: "cred-1" }));

async function redirectOf(path: string) {
  const response = await middleware(new NextRequest(`${ORIGIN}${path}`));
  const location = response.headers.get("location");
  return location ? new URL(location) : null;
}

beforeEach(() => {
  user = {
    id: USER_ID,
    aud: "authenticated",
    email: "jane@example.com",
    app_metadata: {},
    user_metadata: {},
    created_at: CREATED,
  };
  stored = null;
  failProfileReads = false;
  profileWrites = [];
  authCalls = [];
  const client: SupabaseClient = createClient("http://supabase.test", "test-key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fakeSupabase },
  });
  vi.spyOn(client.auth, "getUser").mockImplementation(async () => ({
    data: { user },
    error: null,
  }));
  mocks.client = client;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://supabase.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each<ProfileRole>(["admin", "client"])("a disabled %s", (role) => {
  beforeEach(() => {
    stored = profile(role, "disabled");
  });

  it("is refused by every API auth helper", async () => {
    await expect(getApiAuthContext()).resolves.toBeNull();
    await expect(requireApiAuthenticatedUser()).rejects.toThrow("UNAUTHORIZED");
    await expect(requireApiAdminUser()).rejects.toThrow("UNAUTHORIZED");
    await expect(requireApiClientUser()).rejects.toThrow("UNAUTHORIZED");
  });

  it("is sent to /login by every page auth helper", async () => {
    await expect(getRouteAuthContext()).resolves.toBeNull();
    await expect(requireAuthenticatedUser()).rejects.toThrow("REDIRECT /login");
    await expect(requireAdminUser()).rejects.toThrow("REDIRECT /login");
    await expect(requireClientUser()).rejects.toThrow("REDIRECT /login");
  });

  it("is refused, and writes nothing, when the email or name changed", async () => {
    user = { ...user, email: "new@example.com", user_metadata: { full_name: "Someone Else" } };

    await expect(getApiAuthContext()).resolves.toBeNull();
    await expect(getRouteAuthContext()).resolves.toBeNull();
    expect(profileWrites).toEqual([]);
  });

  it("gets no profile from the sign-in profile route", async () => {
    const response = await postProfile();

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body).not.toHaveProperty("profile");
    expect(body.error).toMatch(/disabled/);
  });

  it("gets no session from a valid passkey", async () => {
    const response = await signInWithPasskey();

    expect(response.status).toBe(403);
    expect(await response.json()).not.toHaveProperty("redirectTo");
    expect(authCalls).not.toContain("admin/generate_link");
    expect(authCalls).not.toContain("verify");
  });

  it("can't register or manage passkeys", async () => {
    const params = { params: Promise.resolve({ id: "row-1" }) };
    const responses = await Promise.all([
      registerOptions(),
      registerVerify(post("/api/auth/passkey/register/verify")),
      listCredentials(),
      renameCredential(post("/api/auth/passkey/credentials/row-1", { friendly_name: "x" }), params),
      deleteCredential(post("/api/auth/passkey/credentials/row-1"), params),
    ]);

    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
  });

  it("lands on /login without a redirect loop", async () => {
    for (const path of ["/portal", "/portal/tickets", "/admin", "/admin/clients/new"]) {
      const target = await redirectOf(path);
      expect(target?.pathname).toBe("/login");
      expect(await redirectOf(`${target?.pathname}${target?.search}`)).toBeNull();
    }
    expect(await redirectOf("/login")).toBeNull();
  });
});

describe.each<ProfileStatus>(["invited", "active"])("an %s profile", (status) => {
  it("keeps client access", async () => {
    stored = profile("client", status);
    expect((await redirectOf("/login"))?.pathname).toBe("/portal");
    expect(await redirectOf("/portal")).toBeNull();
    expect(await (await signInWithPasskey()).json()).toEqual({ verified: true, redirectTo: "/portal" });

    await expect(requireApiClientUser()).resolves.toMatchObject({ membership });
    await expect(requireClientUser()).resolves.toMatchObject({ profile: { id: USER_ID } });
    expect((await postProfile()).status).toBe(200);
    expect((await listCredentials()).status).toBe(200);
  });

  it("keeps admin access", async () => {
    stored = profile("admin", status);
    expect((await redirectOf("/login"))?.pathname).toBe("/admin");
    expect((await redirectOf("/portal"))?.pathname).toBe("/admin");
    expect(await redirectOf("/admin")).toBeNull();
    expect(await (await signInWithPasskey()).json()).toEqual({ verified: true, redirectTo: "/admin" });

    await expect(requireApiAdminUser()).resolves.toMatchObject({ profile: { id: USER_ID } });
    await expect(requireAdminUser()).resolves.toMatchObject({ profile: { id: USER_ID } });
  });
});

describe("passkey sign-in edge cases", () => {
  it("creates no session when the profile can't be read", async () => {
    stored = profile("client", "disabled");
    failProfileReads = true;

    const response = await signInWithPasskey();

    expect(response.status).toBe(500);
    expect(authCalls).not.toContain("admin/generate_link");
  });

  it("still signs in a user whose profile doesn't exist yet", async () => {
    expect(await (await signInWithPasskey()).json()).toEqual({ verified: true, redirectTo: "/portal" });
  });
});
