// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// The config you add here will be used whenever one of the edge features is loaded.
// Note that this config is unrelated to the Vercel Edge Runtime and is also required when running locally.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import {
  scrubSmsConsentEvent,
  scrubSmsConsentSpan,
} from "./src/lib/sentryScrub";

Sentry.init({
  dsn: "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032",

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // /api/sms-consent carries a name, mobile number, and opt-in choice. /privacy
  // promises that never reaches Sentry: strip it from errors and spans for
  // that route (src/lib/sentryScrub.ts). The route runs on Node.js; this
  // covers middleware and anything else on the edge that sees the request.
  beforeSend: scrubSmsConsentEvent,
  beforeSendSpan: scrubSmsConsentSpan,

  dataCollection: {
    // To disable sending user data and HTTP bodies, uncomment the lines below. For more info visit:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/configuration/options/#dataCollection
    // userInfo: false,
    // httpBodies: [],
  },
});
