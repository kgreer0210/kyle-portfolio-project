import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeLeadDb } from "@/lib/contactLeadDeliveryTesting";
import type { Qualification } from "@/lib/leadQualification";

const world = vi.hoisted(() => ({
  scheduled: [] as Array<() => unknown>,
  client: null as unknown,
  qualify: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    world.scheduled.push(task);
  },
}));
vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => {
    if (!world.client) throw new Error("Missing required environment variable");
    return world.client;
  },
}));
vi.mock("@/lib/leadQualification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/leadQualification")>()),
  qualifyLead: world.qualify,
}));

import { POST } from "@/app/api/contact/route";
import { POST as POST_TIER } from "@/app/api/contact/tier/route";

const form = {
  name: "Jane",
  email: "jane@example.com",
  subject: "Web app",
  message: "I need a booking site.",
};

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
let resendStatus: number;
let discordStatus: number;
let sent: string[];
let ip = 0;

function submit() {
  ip += 1;
  return POST(
    new NextRequest("http://app.test/api/contact", {
      method: "POST",
      headers: { "x-forwarded-for": `10.0.0.${ip}`, "content-type": "application/json" },
      body: JSON.stringify(form),
    }),
  );
}

async function runBackground() {
  for (const task of world.scheduled.splice(0)) await task();
}

beforeEach(() => {
  db = createFakeLeadDb();
  world.client = db.client;
  world.scheduled.length = 0;
  world.qualify.mockReset().mockResolvedValue(qualification);
  resendStatus = 200;
  discordStatus = 204;
  sent = [];
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.test/webhook");
  vi.stubGlobal("fetch", async (url: string) => {
    if (String(url).includes("discord.test")) {
      sent.push("discord");
      return new Response(null, { status: discordStatus });
    }
    sent.push("email");
    return Response.json(
      resendStatus === 200
        ? { id: "email-1" }
        : { statusCode: resendStatus, name: "internal_server_error", message: "down" },
      { status: resendStatus },
    );
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/api/contact", () => {
  it("answers once the Lead is stored, then qualifies and notifies in the background", async () => {
    const response = await submit();

    expect(response.status).toBe(200);
    expect(db.leads).toHaveLength(1);
    expect(world.qualify).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(db.deliveries[0]).toMatchObject({ lead_id: db.leads[0].id, status: "pending" });
    expect(await response.json()).toMatchObject({ tier: "medium", tierRef: db.deliveries[0].id });

    await runBackground();

    expect(sent.sort()).toEqual(["discord", "email"]);
    expect(db.leads[0]).toMatchObject({ score_tier: "high", overall_score: 93 });
    expect(db.deliveries[0]).toMatchObject({
      status: "done",
      attempts: 1,
      email_status: "sent",
      discord_status: "sent",
      qualification,
    });
  });

  it("keeps a failed channel for the retry and records an unconfigured one apart", async () => {
    resendStatus = 500;
    vi.stubEnv("DISCORD_WEBHOOK_URL", "");

    expect((await submit()).status).toBe(200);
    await runBackground();

    expect(db.deliveries[0]).toMatchObject({
      status: "pending",
      lease_expires_at: null,
      email_status: "failed",
      email_error: "internal_server_error:500",
      discord_status: "not_configured",
    });
  });

  it("leaves the delivery for the cron when background work fails", async () => {
    db.failing.add("rpc claim_contact_lead_delivery");
    expect((await submit()).status).toBe(200);
    await expect(runBackground()).resolves.toBeUndefined();
    expect(db.deliveries[0]).toMatchObject({ status: "pending", attempts: 0 });
  });

  it.each(["POST contact_leads", "POST contact_lead_deliveries"])(
    "delivers before answering when %s fails",
    async (operation) => {
      db.failing.add(operation);
      const response = await submit();

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ tier: "high" });
      expect(sent.sort()).toEqual(["discord", "email"]);
      expect(world.scheduled).toHaveLength(0);
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("jane@example.com");
    },
  );

  it("delivers before answering when the database is not configured", async () => {
    world.client = null;
    expect((await submit()).status).toBe(200);
    expect(sent.sort()).toEqual(["discord", "email"]);
  });

  it("returns an error when the Lead was not stored and no channel delivered", async () => {
    db.failing.add("POST contact_leads");
    resendStatus = 500;
    vi.stubEnv("DISCORD_WEBHOOK_URL", "");
    expect((await submit()).status).toBe(500);
  });

  it("succeeds when the Lead was not stored but one channel delivered", async () => {
    db.failing.add("POST contact_leads");
    resendStatus = 500;
    expect((await submit()).status).toBe(200);
  });
});

describe("/api/contact/tier", () => {
  const ask = (body: unknown) =>
    POST_TIER(
      new NextRequest("http://app.test/api/contact/tier", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );

  it("answers only the tier, once it is known", async () => {
    const { tierRef } = await (await submit()).json();
    expect(await (await ask({ tierRef })).json()).toEqual({ tier: null });
    await runBackground();
    expect(await (await ask({ tierRef })).json()).toEqual({ tier: "high" });
  });

  it("rejects a malformed reference and reports a failed lookup", async () => {
    expect((await ask({ tierRef: "1" })).status).toBe(400);
    db.failing.add("GET contact_lead_deliveries");
    expect((await ask({ tierRef: "3f2b8c1e-9d4a-4c7b-8e21-5a6f7b8c9d0e" })).status).toBe(503);
  });
});
