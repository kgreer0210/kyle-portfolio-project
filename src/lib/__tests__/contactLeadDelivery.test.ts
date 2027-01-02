import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeLeadDb } from "@/lib/contactLeadDeliveryTesting";
import type { Qualification } from "@/lib/leadQualification";

const world = vi.hoisted(() => ({ client: null as unknown, qualify: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => world.client }));
vi.mock("@/lib/leadQualification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/leadQualification")>()),
  qualifyLead: world.qualify,
}));

import {
  deliverStoredContactLead,
  getContactLeadTier,
  MAX_DELIVERY_ATTEMPTS,
  storeContactLead,
  sweepContactLeadDeliveries,
} from "@/lib/contactLeadDelivery";

const lead = { name: "Jane", email: "jane@example.com", subject: "Web app", message: "Help." };
const qualification: Qualification = {
  intent: "hire",
  project_type: "web_app",
  project_fit_score: 90,
  budget_signal: "explicit_high",
  timeline: "asap",
  seriousness_score: 90,
  reasoning: "Specific project.",
  recommended_action: "Reply today.",
  overall_score: 93,
  score_tier: "high",
};

let db: ReturnType<typeof createFakeLeadDb>;
let up: { email: boolean; discord: boolean };
let calls: Array<{ channel: string; body: string; key: string | null }>;

async function store() {
  const { deliveryId } = await storeContactLead(lead, { ipAddress: "10.0.0.1", userAgent: null });
  return deliveryId!;
}
const sweep = (limit?: number) => sweepContactLeadDeliveries({ deadline: Date.now() + 60_000, limit });
const nextDay = () => vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
const count = (channel: string) => calls.filter((call) => call.channel === channel).length;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
  db = createFakeLeadDb();
  world.client = db.client;
  world.qualify.mockReset().mockResolvedValue(qualification);
  up = { email: true, discord: true };
  calls = [];
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.test/webhook");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const channel = String(url).includes("discord.test") ? "discord" : "email";
    calls.push({ channel, body: String(init.body), key: new Headers(init.headers).get("idempotency-key") });
    if (channel === "discord") return new Response(null, { status: up.discord ? 204 : 503 });
    return up.email
      ? Response.json({ id: "email-1" })
      : Response.json({ statusCode: 429, name: "rate_limit_exceeded", message: "slow down" }, { status: 429 });
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("contact lead delivery", () => {
  it("retries only the failed channel, with the same email and idempotency key", async () => {
    up.email = false;
    await deliverStoredContactLead(await store(), lead);
    expect(db.deliveries[0]).toMatchObject({ status: "pending", email_error: "rate_limit_exceeded:429" });

    // Not due again straight away.
    expect((await sweep()).attempted).toBe(0);

    up.email = true;
    world.qualify.mockResolvedValue(null);
    nextDay();
    expect(await sweep()).toEqual({ attempted: 1, done: 1, retrying: 0, exhausted: 0, errors: 0 });

    expect(count("discord")).toBe(1);
    const [first, second] = calls.filter((call) => call.channel === "email");
    expect(first.key).toBe(`contact-lead/${db.leads[0].id}`);
    expect(second).toEqual(first);
    expect(world.qualify).toHaveBeenCalledTimes(1);
    expect(db.deliveries[0]).toMatchObject({ status: "done", attempts: 2, email_error: null });
  });

  it("keeps an unavailable qualification unavailable on retry", async () => {
    world.qualify.mockResolvedValue(null);
    up.email = false;
    await deliverStoredContactLead(await store(), lead);
    world.qualify.mockResolvedValue(qualification);
    nextDay();
    await sweep();
    expect(world.qualify).toHaveBeenCalledTimes(1);
  });

  it("delivers a Lead whose background task never ran", async () => {
    await store();
    expect(await sweep()).toMatchObject({ attempted: 1, done: 1 });
    expect(db.leads[0].score_tier).toBe("high");
    expect(calls).toHaveLength(2);
  });

  it("sends once when two sweeps overlap", async () => {
    await store();
    const results = await Promise.all([sweep(), sweep()]);
    expect(results[0].attempted + results[1].attempted).toBe(1);
    expect(count("email")).toBe(1);
    expect(count("discord")).toBe(1);
  });

  it("gives up at the attempt cap", async () => {
    up.discord = false;
    await store();
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS + 2; i += 1) {
      await sweep();
      nextDay();
    }
    expect(count("discord")).toBe(MAX_DELIVERY_ATTEMPTS);
    expect(count("email")).toBe(1);
    expect(db.deliveries[0]).toMatchObject({ status: "exhausted", discord_error: "http_503" });
  });

  it("does not close a failed channel that lost its configuration", async () => {
    up.email = false;
    await deliverStoredContactLead(await store(), lead);
    vi.stubEnv("RESEND_API_KEY", "");
    nextDay();
    expect(await sweep()).toMatchObject({ retrying: 1 });
    expect(db.deliveries[0]).toMatchObject({ email_status: "failed", email_error: "not_configured" });
  });

  it("sends nothing when the qualification could not be saved", async () => {
    db.failing.add("rpc save_contact_lead_qualification");
    await store();
    expect(await sweep()).toMatchObject({ attempted: 1, retrying: 1, errors: 1 });
    expect(calls).toHaveLength(0);
  });

  it("moves on after a Lead that is gone", async () => {
    await store();
    db.leads.length = 0;
    vi.setSystemTime(Date.now() + 1000);
    await store();
    expect(await sweep()).toMatchObject({ attempted: 2, done: 1, retrying: 1, errors: 1 });
  });

  it("stops at the batch size and at the deadline", async () => {
    await store();
    await store();
    expect((await sweepContactLeadDeliveries({ deadline: Date.now() })).attempted).toBe(0);
    expect((await sweep(1)).attempted).toBe(1);
  });

  it("reports the tier once known, and only for a recent Lead", async () => {
    const id = await store();
    expect(await getContactLeadTier(id)).toBeNull();
    await deliverStoredContactLead(id, lead);
    expect(await getContactLeadTier(id)).toBe("high");
    nextDay();
    expect(await getContactLeadTier(id)).toBe("medium");
  });
});
