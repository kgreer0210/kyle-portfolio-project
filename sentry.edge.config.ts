// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// The config you add here will be used whenever one of the edge features is loaded.
// Note that this config is unrelated to the Vercel Edge Runtime and is also required when running locally.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import {
  SERVER_TRACE_PROPAGATION_TARGETS,
  sentryPrivacyIntegration,
  sentryPrivacyOptions,
} from "./src/lib/sentryScrub";

Sentry.init({
  dsn: "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032",

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // Default-deny on every route, as on the server: middleware sees the
  // request (cookies, ?share=, headers) of every page (src/lib/sentryScrub.ts).
  ...sentryPrivacyOptions,
  // No sentry-trace or baggage header on outgoing requests (Twilio, Notion, Resend).
  tracePropagationTargets: SERVER_TRACE_PROPAGATION_TARGETS,
  integrations: [sentryPrivacyIntegration()],
});
