import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Next.js 16.3 currently fails when standalone output is combined with
  // Vercel's injected build adapter. Vercel does not consume the standalone
  // artifact, so keep it only for local/self-hosted builds until upstream is
  // fixed: https://github.com/vercel/next.js/issues/96646
  output: process.env.VERCEL ? undefined : "standalone",
  // The chat assistant reads markdown knowledge files from
  // src/data/knowledge/ at runtime via fs.readFileSync. Because the path is
  // built from process.cwd() and a variable filename, @vercel/nft can't
  // statically trace those reads — so without this, the .md files won't be
  // bundled into the serverless function and the system prompt would ship
  // empty in production (no bio, no scoping rules, no guardrails).
  // The public blog was removed (PR #90) and every /blog URL now 404s. Send the
  // removed section, including the old post that still earns impressions, to
  // the homepage with a permanent (308) redirect.
  async redirects() {
    return [
      {
        source: "/blog/life-is-full-and-i-wouldnt-trade-it",
        destination: "/",
        permanent: true,
      },
      { source: "/blog", destination: "/", permanent: true },
      { source: "/blog/:path*", destination: "/", permanent: true },
    ];
  },
  outputFileTracingIncludes: {
    "/api/chat": ["./src/data/knowledge/**/*.md"],
    "/api/chat/end": ["./src/data/knowledge/**/*.md"],
    // Ticket triage reads ticket-triage.md and the ticket assistant reads
    // ticket-assist.md the same way.
    "/api/crm/tickets": ["./src/data/knowledge/**/*.md"],
    "/api/crm/tickets/assist": ["./src/data/knowledge/**/*.md"],
    // Text Tickets are triaged from the Twilio inbound-SMS webhook.
    "/api/twilio/sms": ["./src/data/knowledge/**/*.md"],
    // Logged tickets run the same triage after creation.
    "/api/admin/tickets/logged": ["./src/data/knowledge/**/*.md"],
    // Assigning again can resume an older assignment's follow-up, which triages.
    "/api/admin/unmatched-texts/*/assign": ["./src/data/knowledge/**/*.md"],
    // Convert to Ticket triages the new Ticket after the response.
    "/api/admin/inbox/*/convert": ["./src/data/knowledge/**/*.md"],
    // The daily cron resumes unfinished follow-ups, which can run triage.
    "/api/cron/notion-sync": ["./src/data/knowledge/**/*.md"],
  },
};

export default withSentryConfig(nextConfig, {
  // For all available options, see:
  // https://www.npmjs.com/package/@sentry/webpack-plugin#options

  org: "kygr-solutions",

  project: "kyle-portofolio-project",

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  widenClientFileUpload: true,

  // No `tunnelRoute`: the SDK's tunnel forwards the visitor's IP, User-Agent,
  // Origin and Referer to Sentry. The browser posts to our own /monitoring
  // route instead, which forwards only the envelope (src/lib/sentryTunnel.ts).

  webpack: {
    // Enables automatic instrumentation of Vercel Cron Monitors. (Does not yet work with App Router route handlers.)
    // See the following for more information:
    // https://docs.sentry.io/product/crons/
    // https://vercel.com/docs/cron-jobs
    automaticVercelMonitors: true,

    // Tree-shaking options for reducing bundle size
    treeshake: {
      // Automatically tree-shake Sentry logger statements to reduce bundle size
      removeDebugLogging: true,
    },
  },
});
