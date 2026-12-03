// This file configures the initialization of Sentry on the client.
// The added config here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { sentryPrivacyIntegration, sentryPrivacyOptions } from "@/lib/sentryScrub";
import { SENTRY_DSN, SENTRY_TUNNEL_PATH } from "@/lib/sentryTunnel";

Sentry.init({
  dsn: SENTRY_DSN,

  // Our own tunnel: it forwards the envelope only, never the visitor's IP
  // or headers (src/lib/sentryTunnel.ts).
  tunnel: SENTRY_TUNNEL_PATH,

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // Default-deny in the browser too: query strings (?share=), phone
  // numbers and share values are scrubbed from every event, span and
  // breadcrumb (src/lib/sentryScrub.ts).
  ...sentryPrivacyOptions,
  integrations: [sentryPrivacyIntegration()],
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
