// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// The config you add here will be used whenever one of the edge features is loaded.
// Note that this config is unrelated to the Vercel Edge Runtime and is also required when running locally.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import {
  scrubSensitiveEvent,
  scrubSensitiveSpan,
} from "./src/lib/sentryScrub";

Sentry.init({
  dsn: "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032",

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // /api/sms-consent and /sms carry opt-in data, /api/twilio/sms a client's
  // number and text, and /api/share-target, the quick-add page and its
  // /api/admin/tickets/logged posts a shared client text (also in the
  // kygr_share_* cookies). /privacy promises none of that reaches Sentry:
  // strip it from errors and spans (src/lib/sentryScrub.ts).
  // The routes run on Node.js; this covers middleware and anything else on
  // the edge that sees the request.
  beforeSend: scrubSensitiveEvent,
  beforeSendSpan: scrubSensitiveSpan,

  dataCollection: {
    // To disable sending user data and HTTP bodies, uncomment the lines below. For more info visit:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/configuration/options/#dataCollection
    // userInfo: false,
    // httpBodies: [],
  },
});
