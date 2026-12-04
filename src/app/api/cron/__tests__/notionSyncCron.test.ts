import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../../../../../next.config";

const calls: string[] = [];
const sweepOptions: Array<{ deadline?: number }> = [];

vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    async syncNotionTasks() {
      calls.push("sync");
      return { checked: 1, done: 1, reopened: 0, errors: 0 };
    },
    async resumeUnfinishedFollowUps(options: { deadline?: number }) {
      calls.push("follow-ups");
      sweepOptions.push(options);
      return { resumed: 0, errors: 0 };
    },
    async settleStaleHeldAnswers() {
      calls.push("held-answers");
      return { settled: 1, errors: 0 };
    },
  }),
}));

import { GET, maxDuration } from "@/app/api/cron/notion-sync/route";

afterEach(() => {
  calls.length = 0;
  sweepOptions.length = 0;
  vi.unstubAllEnvs();
});

describe("/api/cron/notion-sync", () => {
  it("closes Tickets done in Notion, settles stuck held answers, then resumes follow-ups within a deadline", async () => {
    vi.stubEnv("CRON_SECRET", "test-secret");
    const before = Date.now();
    const response = await GET(
      new NextRequest("http://localhost/api/cron/notion-sync", { headers: { authorization: "Bearer test-secret" } }),
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual(["sync", "held-answers", "follow-ups"]);
    expect(await response.json()).toMatchObject({ heldAnswers: { settled: 1, errors: 0 } });
    const deadline = sweepOptions[0].deadline!;
    expect(deadline).toBeGreaterThan(before);
    expect(deadline).toBeLessThan(before + maxDuration * 1000);
  });

  it("bundles the triage knowledge files, since follow-ups can run triage", () => {
    const includes = (nextConfig as { outputFileTracingIncludes?: Record<string, string[]> })
      .outputFileTracingIncludes;
    expect(includes?.["/api/cron/notion-sync"]).toEqual(["./src/data/knowledge/**/*.md"]);
  });
});
