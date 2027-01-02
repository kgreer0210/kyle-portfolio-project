import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sweep = vi.hoisted(() => vi.fn());
vi.mock("@/lib/contactLeadDelivery", () => ({ sweepContactLeadDeliveries: sweep }));
const chatSweep = vi.hoisted(() => vi.fn());
vi.mock("@/lib/chatDigestDelivery", () => ({ sweepChatDigests: chatSweep }));

import { GET, maxDuration } from "@/app/api/cron/lead-delivery/route";

const call = (authorization = "Bearer test-secret") =>
  GET(new NextRequest("http://app.test/api/cron/lead-delivery", { headers: { authorization } }));

beforeEach(() => {
  sweep.mockReset();
  chatSweep.mockReset().mockResolvedValue({ attempted: 1 });
  vi.stubEnv("CRON_SECRET", "test-secret");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/api/cron/lead-delivery", () => {
  it("runs the contact lead sweep with a deadline inside the time limit", async () => {
    sweep.mockResolvedValue({ attempted: 2 });
    const before = Date.now();
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, contactLeads: { attempted: 2 } });
    const { deadline } = sweep.mock.calls[0][0];
    expect(deadline).toBeGreaterThan(before);
    expect(deadline).toBeLessThan(before + maxDuration * 1000);
  });

  it("answers 500 when a sweep throws", async () => {
    sweep.mockRejectedValue(new Error("down"));
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false, contactLeads: { error: "sweep_failed" } });
  });

  it("runs the chat digest sweep under the same deadline", async () => {
    sweep.mockResolvedValue({ attempted: 2 });
    const response = await call();
    expect(await response.json()).toMatchObject({ ok: true, chatDigests: { attempted: 1 } });
    expect(chatSweep.mock.calls[0][0]).toEqual(sweep.mock.calls[0][0]);
  });

  it("keeps each sweep running when the other throws", async () => {
    sweep.mockRejectedValue(new Error("down"));
    expect(await (await call()).json()).toMatchObject({ chatDigests: { attempted: 1 } });

    sweep.mockResolvedValue({ attempted: 2 });
    chatSweep.mockRejectedValue(new Error("down"));
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      ok: false,
      contactLeads: { attempted: 2 },
      chatDigests: { error: "sweep_failed" },
    });
  });

  it("runs nothing without the secret", async () => {
    expect((await call("Bearer wrong")).status).toBe(401);
    expect(sweep).not.toHaveBeenCalled();
    expect(chatSweep).not.toHaveBeenCalled();
  });
});
