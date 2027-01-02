import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDesk } from "@/lib/ticketDesk/testing";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const PHONE = "+14785550123";

const world = vi.hoisted(() => ({ desk: null as unknown }));

vi.mock("@/lib/api-auth", () => ({ requireApiAdminUser: async () => ({ user: { id: "admin" } }) }));
vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => {
    const builder: Record<string, unknown> = {};
    for (const method of ["from", "select", "eq"]) builder[method] = () => builder;
    builder.maybeSingle = async () => ({ data: { id: "phone-1" }, error: null });
    return builder;
  },
}));
vi.mock("@/lib/ticketDesk/production", async (original) => ({
  ...(await original<typeof import("@/lib/ticketDesk/production")>()),
  createProductionTicketDesk: () => world.desk,
}));

import { POST } from "@/app/api/admin/clients/[organizationId]/phones/welcome/route";
import { createSupabaseTicketStore, welcomeContactNumbers } from "@/lib/ticketDesk/production";

function setup() {
  const test = createTestDesk();
  test.store.addOrganization({ id: ORG, name: "Acme" });
  test.store.addContactPhone({ organizationId: ORG, contactName: "Jane", phoneE164: PHONE });
  world.desk = test.desk;
  return test;
}

function resend() {
  return POST(
    new NextRequest("https://kygrsolutions.test/api/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phone: PHONE }),
    }),
    { params: Promise.resolve({ organizationId: ORG }) },
  );
}

function captureLogs() {
  const logged: unknown[][] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args);
    });
  }
  return logged;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("welcome text consent in the admin routes", () => {
  it("tells Kyle how the client can opt in when a resend is refused", async () => {
    const { sms } = setup();
    const logged = captureLogs();

    const body = await (await resend()).json();

    expect(body.status).toBe("no_consent");
    expect(body.message).toMatch(/\/sms/);
    expect(body.message).toMatch(/START/);
    expect(sms.sent).toEqual([]);
    expect(logged).toEqual([]);
  });

  it("sends the welcome through the same control once consent exists", async () => {
    const { sms, store } = setup();
    store.seedWebFormConsent(PHONE);

    expect((await (await resend()).json()).status).toBe("sent");
    expect(sms.sent).toHaveLength(1);
  });

  it("skips a saved number without consent and logs nothing about it", async () => {
    const { desk, sms } = setup();
    const logged = captureLogs();

    await welcomeContactNumbers([PHONE], () => desk);

    expect(sms.sent).toEqual([]);
    expect(logged).toEqual([]);
  });
});

describe("Supabase ticket store: SMS consent status", () => {
  function storeWith(result: { data: unknown; error: unknown }) {
    const rpc = vi.fn(async () => result);
    const store = createSupabaseTicketStore({ rpc } as unknown as Parameters<typeof createSupabaseTicketStore>[0]);
    return { store, rpc };
  }

  it.each(["opted_in", "no_consent", "opted_out"])("reads %s from sms_consent_status", async (status) => {
    const { store, rpc } = storeWith({ data: status, error: null });

    expect(await store.getSmsConsentStatus(PHONE)).toBe(status);
    expect(rpc).toHaveBeenCalledWith("sms_consent_status", { p_phone_e164: PHONE });
  });

  it.each([
    { data: null, error: { code: "PGRST202", message: `no function for ${PHONE}` } },
    { data: null, error: null },
    { data: true, error: null },
  ])("throws on a failed or unknown answer", async (result) => {
    const { store } = storeWith(result);

    await expect(store.getSmsConsentStatus(PHONE)).rejects.toMatchObject({ name: "SafeOperationError" });
  });
});
