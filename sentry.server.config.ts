// This file configures the initialization of Sentry on the server.
// The config you add here will be used whenever the server handles a request.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import {
  ignoreSmsConsentRequestBody,
  scrubSmsConsentEvent,
  scrubSmsConsentSpan,
} from "./src/lib/sentryScrub";

Sentry.init({
  dsn: "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032",

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // /api/sms-consent carries a name, mobile number, and opt-in choice. /privacy
  // promises that never reaches Sentry: strip it from errors and spans for
  // that route (src/lib/sentryScrub.ts).
  beforeSend: scrubSmsConsentEvent,
  beforeSendSpan: scrubSmsConsentSpan,
  integrations: [
    // Same as the Next.js SDK's default (incoming spans come from Next.js), plus
    // never reading the /api/sms-consent request body.
    Sentry.httpIntegration({
      disableIncomingRequestSpans: true,
      ignoreRequestBody: ignoreSmsConsentRequestBody,
    }),
  ],

  dataCollection: {
    // To disable sending user data and HTTP bodies, uncomment the lines below. For more info visit:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/configuration/options/#dataCollection
    // userInfo: false,
    // httpBodies: [],
  },
});
