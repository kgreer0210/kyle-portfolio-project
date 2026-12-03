// This file configures the initialization of Sentry on the client.
// The added config here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { sentryPrivacyIntegration, sentryPrivacyOptions } from "@/lib/sentryScrub";

Sentry.init({
  dsn: "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032",

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // Default-deny in the browser too: page URLs (?share=), Referer and
  // User-Agent headers, navigation and fetch breadcrumbs, and the visitor's
  // IP never reach Sentry (src/lib/sentryScrub.ts).
  ...sentryPrivacyOptions,
  integrations: [sentryPrivacyIntegration()],
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
