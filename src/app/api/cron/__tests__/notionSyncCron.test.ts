import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../../../../../next.config";

const calls: string[] = [];
const sweepOptions: Array<{ deadline?: number }> = [];
const relayOptions: Array<{ deadline?: number }> = [];

vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    async syncNotionTasks() {
      calls.push("sync");
      return { checked: 1, done: 1, reopened: 0, errors: 0 };
    },
    async retryFailedRelayAlerts(options: { deadline?: number }) {
      calls.push("relay-alerts");
      relayOptions.push(options);
      return { retried: 1, delivered: 1, errors: 0 };
    },
    async resumeUnfinishedFollowUps(options: { deadline?: number }) {
      calls.push("follow-ups");
      sweepOptions.push(options);
      return { resumed: 0, errors: 0 };
    },
    async sweepStagedTextDeliveries() {
      calls.push("staged-statuses");
      return { removed: 2 };
    },
  }),
}));

import { GET, maxDuration } from "@/app/api/cron/notion-sync/route";

afterEach(() => {
  calls.length = 0;
  sweepOptions.length = 0;
  relayOptions.length = 0;
  vi.unstubAllEnvs();
});

describe("/api/cron/notion-sync", () => {
  it("closes Tickets done in Notion before resuming follow-ups, which get a deadline inside the time limit", async () => {
    vi.stubEnv("CRON_SECRET", "test-secret");
    const before = Date.now();
    const response = await GET(
      new NextRequest("http://localhost/api/cron/notion-sync", { headers: { authorization: "Bearer test-secret" } }),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual(["sync", "relay-alerts", "follow-ups", "staged-statuses"]);
    expect(await response.json()).toMatchObject({ stagedDeliveryStatuses: { removed: 2 } });
    const deadline = sweepOptions[0].deadline!;
    expect(deadline).toBeGreaterThan(before);
    expect(deadline).toBeLessThan(before + maxDuration * 1000);
    expect(relayOptions[0].deadline!).toBeGreaterThan(before);
    expect(relayOptions[0].deadline!).toBeLessThanOrEqual(deadline);
  });

  it("bundles the triage knowledge files, since follow-ups can run triage", () => {
    const includes = (nextConfig as { outputFileTracingIncludes?: Record<string, string[]> })
      .outputFileTracingIncludes;
    expect(includes?.["/api/cron/notion-sync"]).toEqual(["./src/data/knowledge/**/*.md"]);
  });
});
