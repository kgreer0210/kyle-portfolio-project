// This file configures the initialization of Sentry on the server.
// The config you add here will be used whenever the server handles a request.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import {
  ignoreSensitiveRequestBody,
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
  beforeSend: scrubSensitiveEvent,
  beforeSendSpan: scrubSensitiveSpan,
  integrations: [
    // Same as the Next.js SDK's default (incoming spans come from Next.js), plus
    // never reading the request body on those routes.
    Sentry.httpIntegration({
      disableIncomingRequestSpans: true,
      ignoreRequestBody: ignoreSensitiveRequestBody,
    }),
  ],

  dataCollection: {
    // To disable sending user data and HTTP bodies, uncomment the lines below. For more info visit:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/configuration/options/#dataCollection
    // userInfo: false,
    // httpBodies: [],
  },
});
