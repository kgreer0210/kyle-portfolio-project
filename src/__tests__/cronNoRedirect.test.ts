import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import nextConfig from "../../next.config";

vi.mock("@supabase/ssr", () => ({ createServerClient: vi.fn() }));

import { config as middlewareConfig } from "../../middleware";
import { GET as bankUploadSweep } from "@/app/api/cron/bank-upload-sweep/route";
import { GET as leadDelivery } from "@/app/api/cron/lead-delivery/route";
import { GET as notionSync } from "@/app/api/cron/notion-sync/route";

// Since @sentry/nextjs 11.29, automaticVercelMonitors reports any 3xx answer
// to a Vercel Cron Job as a failed check-in, because Vercel does not follow
// redirects. Every cron path must answer directly: no middleware redirect,
// no next.config redirect, and no redirect from the handler itself.

const crons = (
  JSON.parse(readFileSync(join(process.cwd(), "vercel.json"), "utf8")) as {
    crons: Array<{ path: string }>;
  }
).crons;

function matcherToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("/")
    .map((segment) => {
      if (/^:\w+\*$/.test(segment)) return "(?:/.*)?";
      if (/^:\w+$/.test(segment)) return "/[^/]+";
      return segment ? `/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` : "";
    })
    .join("");
  return new RegExp(`^${source || "/"}$`);
}

describe("Vercel Cron Jobs never get a redirect", () => {
  it("lists the cron routes this test covers", () => {
    expect(crons.map((cron) => cron.path).sort()).toEqual([
      "/api/cron/bank-upload-sweep",
      "/api/cron/lead-delivery",
      "/api/cron/notion-sync",
    ]);
  });

  it("keeps every cron path outside the middleware, which redirects to /login", () => {
    for (const { path } of crons) {
      for (const pattern of middlewareConfig.matcher) {
        expect(matcherToRegExp(pattern).test(path), `${pattern} matches ${path}`).toBe(false);
      }
    }
  });

  it("keeps every cron path out of next.config redirects", async () => {
    const redirects =
      ((await (nextConfig as { redirects?: () => Promise<Array<{ source: string }>> }).redirects?.()) ?? []);
    for (const { path } of crons) {
      for (const { source } of redirects) {
        expect(matcherToRegExp(source).test(path), `${source} matches ${path}`).toBe(false);
      }
    }
  });

  it("answers an unauthorized call with 401, not a redirect", async () => {
    vi.stubEnv("CRON_SECRET", "test-secret");
    try {
      for (const [path, handler] of [
        ["/api/cron/notion-sync", notionSync],
        ["/api/cron/bank-upload-sweep", bankUploadSweep],
        ["/api/cron/lead-delivery", leadDelivery],
      ] as const) {
        const response = await handler(new NextRequest(`http://localhost${path}`));
        expect(response.status).toBe(401);
        expect(response.headers.get("location")).toBeNull();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
