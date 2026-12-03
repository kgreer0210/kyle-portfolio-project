// This file configures the initialization of Sentry on the server.
// The config you add here will be used whenever the server handles a request.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import {
  SERVER_TRACE_PROPAGATION_TARGETS,
  ignoreAllRequestBodies,
  sentryPrivacyIntegration,
  sentryPrivacyOptions,
} from "./src/lib/sentryScrub";

Sentry.init({
  dsn: "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032",

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // Many routes carry a client's number, texts, consent data or a shared
  // text, which /privacy promises never reach Sentry. sentryPrivacyOptions
  // is default-deny on every route: no bodies, headers, cookies, query
  // strings or IPs are collected, and every error, span and breadcrumb is
  // scrubbed (src/lib/sentryScrub.ts). It also pins the trace lifecycle.
  ...sentryPrivacyOptions,
  // No sentry-trace or baggage header on outgoing requests (Twilio, Notion, Resend).
  tracePropagationTargets: SERVER_TRACE_PROPAGATION_TARGETS,
  integrations: [
    sentryPrivacyIntegration(),
    // Same as the Next.js SDK's default (incoming spans come from Next.js), plus
    // never reading any request body.
    Sentry.httpIntegration({
      disableIncomingRequestSpans: true,
      ignoreRequestBody: ignoreAllRequestBodies,
    }),
  ],
});
