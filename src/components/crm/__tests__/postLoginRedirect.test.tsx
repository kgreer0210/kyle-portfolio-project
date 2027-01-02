// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const replace = vi.hoisted(() => vi.fn());
const profile = vi.hoisted(() => ({ role: "admin", status: "active" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, refresh: vi.fn() }),
}));

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: async () => ({ id: "credential" }),
  startRegistration: async () => ({ id: "credential" }),
}));

vi.mock("@/lib/supabase/browser", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      signInWithPassword: async () => ({ error: null }),
      exchangeCodeForSession: async () => ({ error: null }),
      getUser: async () => ({ data: { user: { id: "user-1" } } }),
      getSession: async () => ({ data: { session: {} }, error: null }),
      updateUser: async () => ({ error: null }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { ...profile } }) }),
      }),
    }),
  }),
}));

import AuthCallbackHandler from "../AuthCallbackHandler";
import InviteAcceptance from "../InviteAcceptance";
import LoginForm from "../LoginForm";
import PasskeyLogin from "../PasskeyLogin";
import ResetPasswordForm from "../ResetPasswordForm";

const ORIGIN = "https://www.kygrsolutions.com";
const VALID = "/admin/tickets?view=all&q=printer%20jam#latest";
const UNSAFE = ["/\t/evil.com", "/.//evil.com", "/a/..//evil.com", "/.\\/evil.com"];

let location: { href: string; origin: string; hash: string; pathname: string; search: string };

beforeEach(() => {
  location = { href: `${ORIGIN}/auth/callback`, origin: ORIGIN, hash: "", pathname: "/auth/callback", search: "" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url === "/api/auth/profile"
          ? { profile: { ...profile } }
          : url.endsWith("/verify")
            ? { verified: true, redirectTo: "/admin" }
            : { challenge: "challenge" },
      ),
    ),
  );
});

afterEach(() => {
  cleanup();
  replace.mockReset();
  vi.unstubAllGlobals();
});

async function routed(): Promise<string> {
  await waitFor(() => expect(replace).toHaveBeenCalledOnce());
  return replace.mock.calls[0][0];
}

async function navigated(): Promise<string> {
  await waitFor(() => expect(location.href).not.toBe(`${ORIGIN}/auth/callback`));
  return location.href;
}

async function savePassword() {
  const change = { target: { value: "long-enough-1" } };
  fireEvent.change(await screen.findByLabelText("New password"), change);
  fireEvent.change(screen.getByLabelText("Confirm new password"), change);
  fireEvent.click(screen.getByRole("button", { name: "Create password" }));
  return routed();
}

const flows: { name: string; fallback: string; run: (next: string) => Promise<string> }[] = [
  {
    name: "password sign-in",
    fallback: "/admin",
    run: (next) => {
      render(<LoginForm next={next} />);
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "kyle@example.com" } });
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "long-enough-1" } });
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      return routed();
    },
  },
  {
    name: "passkey sign-in",
    fallback: "/admin",
    run: (next) => {
      render(<PasskeyLogin next={next} />);
      fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
      return routed();
    },
  },
  {
    name: "password update",
    fallback: "/admin",
    run: (next) => {
      render(<ResetPasswordForm initialMode="invite" next={next} />);
      return savePassword();
    },
  },
  {
    name: "invite with a passkey",
    fallback: "/portal",
    run: (next) => {
      vi.stubGlobal("PublicKeyCredential", function PublicKeyCredential() {});
      render(<InviteAcceptance next={next} />);
      fireEvent.click(screen.getByRole("button", { name: "Create a passkey" }));
      return routed();
    },
  },
  {
    name: "invite with a password",
    fallback: "/admin",
    run: (next) => {
      render(<InviteAcceptance next={next} />);
      return savePassword();
    },
  },
  {
    name: "auth callback",
    fallback: "/admin",
    run: (next) => {
      vi.stubGlobal("location", location);
      render(<AuthCallbackHandler code="code" next={next} />);
      return navigated();
    },
  },
  {
    name: "invite callback",
    fallback: "/admin",
    run: async (next) => {
      vi.stubGlobal("location", location);
      render(<AuthCallbackHandler code="code" type="invite" next={next} />);
      const url = new URL(await navigated());
      expect(url.origin + url.pathname).toBe(`${ORIGIN}/reset-password`);
      return url.searchParams.get("next") ?? "";
    },
  },
];

describe.each(flows)("redirect after $name", ({ fallback, run }) => {
  it("keeps a same-site path with its query and hash", async () => {
    expect(await run(VALID)).toBe(VALID);
  });

  it.each(UNSAFE)("falls back to the default page for %j", async (next) => {
    expect(await run(next)).toBe(fallback);
  });
});
