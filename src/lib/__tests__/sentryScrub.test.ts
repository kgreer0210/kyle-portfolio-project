import {
  continueTrace,
  createStackParser,
  createTransport,
  getCurrentScope,
  getIsolationScope,
  requestDataIntegration,
  setCurrentClient,
  startSpan,
  withIsolationScope,
  withScope,
} from "@sentry/core";
import { ServerRuntimeClient } from "@sentry/core/server";
import { describe, expect, it } from "vitest";
import {
  SENTRY_DATA_COLLECTION,
  SENTRY_TRACE_LIFECYCLE,
  ignoreAllRequestBodies,
  scrubBreadcrumb,
  scrubEnvelopeHeader,
  scrubEvent,
  scrubSpan,
  scrubText,
  scrubTransactionEvent,
  sentryPrivacyIntegration,
  sentryPrivacyOptions,
} from "@/lib/sentryScrub";

// Synthetic data only.
const PHONE = "+14785550123";
const PHONE_LOCAL = "(478) 555-0123";
const PHONE_DASHED = "478-555-0177";
const PHONE_DIGITS = "4785550188";
const CLIENT_TEXT = "synthetic client text about the hero image";
const SHARE_REF = "sharetoken123";
const SHARE_COOKIE = "kygr_share_text=sharedvalue999";
const IP = "203.0.113.9";
const SESSION = "secret-session-cookie";
const TRACE_ID = "1234567890abcdef1234567890abcdef";
const SPAN_ID = "1234567890abcdef";
const ORG = "0b9a3c1e-5d2f-4a6b-8c7d-9e0f1a2b3c4d";

const SECRETS = [
  PHONE,
  "4785550123",
  PHONE_LOCAL,
  "555-0123",
  PHONE_DASHED,
  PHONE_DIGITS,
  CLIENT_TEXT,
  SHARE_REF,
  "sharedvalue999",
  IP,
  SESSION,
  "share=",
  "Mozilla/5.0",
];

function expectClean(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
}

const ROUTES = [
  "/api/twilio/sms",
  "/api/share-target",
  "/admin/tickets/new",
  "/api/admin/tickets/logged",
  "/api/admin/tickets/logged/suggest",
  "/api/sms-consent",
  "/sms",
  "/api/admin/clients",
  `/api/admin/clients/${ORG}/phones`,
  `/api/admin/clients/${ORG}/phones/welcome`,
  "/services",
];

function errorEvent(route: string) {
  return {
    event_id: "abcdef1234567890abcdef1234567890",
    message: `Failed for ${PHONE} and ${PHONE_LOCAL}`,
    transaction: `POST ${route}?share=${SHARE_REF}`,
    exception: {
      values: [
        {
          type: "Error",
          value: `Duplicate number ${PHONE_DASHED} at ${route}?share=${SHARE_REF}`,
          stacktrace: { frames: [{ filename: "app:///route.js", lineno: 12 }] },
        },
      ],
    },
    request: {
      url: `https://www.kygrsolutions.com${route}?share=${SHARE_REF}&phone=${encodeURIComponent(PHONE)}`,
      method: "POST",
      data: { From: PHONE, Body: CLIENT_TEXT, phones: [{ phone: PHONE_LOCAL }] },
      cookies: { session: SESSION, kygr_share_text: "sharedvalue999" },
      headers: {
        cookie: `session=${SESSION}; ${SHARE_COOKIE}`,
        "x-forwarded-for": IP,
        "user-agent": "Mozilla/5.0 test",
        referer: `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
      },
      query_string: `share=${SHARE_REF}`,
      env: { REMOTE_ADDR: IP },
    },
    user: { id: "user-1", ip_address: IP, email: "client@example.com", username: PHONE },
    contexts: {
      nextjs: {
        request_path: `${route}?share=${SHARE_REF}`,
        router_path: route,
        router_kind: "App Router",
      },
      trace: { trace_id: TRACE_ID, span_id: SPAN_ID },
    },
    breadcrumbs: [
      { category: "console", message: `got text from ${PHONE_DIGITS}: ${SHARE_COOKIE}` },
      {
        category: "navigation",
        data: { from: `/admin/tickets/new?share=${SHARE_REF}`, to: `${route}?share=${SHARE_REF}` },
      },
      {
        category: "fetch",
        data: { url: `${route}?share=${SHARE_REF}`, method: "POST", "http.query": `?share=${SHARE_REF}` },
      },
    ],
    extra: { phone: PHONE, note: `Shared: kygr_share_text=sharedvalue999` },
    tags: { caller: PHONE_LOCAL },
  };
}

describe("scrubEvent (beforeSend) on every route", () => {
  for (const route of ROUTES) {
    it(`leaves no phone, text, cookie, query, header or IP for ${route}`, () => {
      const event = scrubEvent(errorEvent(route));
      expectClean(event);
      expect(event.request).toEqual({ url: `https://www.kygrsolutions.com${route}`, method: "POST" });
      expect(event.user).toEqual({ id: "user-1" });
      expect(event.contexts.nextjs.request_path).toBe(route);
      expect(event.contexts.nextjs.router_path).toBe(route);
      expect(event.transaction).toBe(`POST ${route}`);
      // IDs and frames are untouched.
      expect(event.event_id).toBe("abcdef1234567890abcdef1234567890");
      expect(event.contexts.trace).toEqual({ trace_id: TRACE_ID, span_id: SPAN_ID });
      expect(event.exception.values[0].stacktrace.frames[0]).toEqual({
        filename: "app:///route.js",
        lineno: 12,
      });
      expect(event.exception.values[0].value).toBe(`Duplicate number [Filtered] at ${route}`);
    });
  }

  it("keeps ordinary text unchanged", () => {
    const sentence = "Ticket #12 failed: status 503 after 3 tries (code 21610) on 2026-12-03.";
    expect(scrubText(sentence)).toBe(sentence);
    const event = scrubEvent({ message: sentence, extra: { count: 42, ok: true } });
    expect(event).toEqual({ message: sentence, extra: { count: 42, ok: true } });
  });

  it("redacts common phone formats", () => {
    for (const phone of [PHONE, PHONE_LOCAL, PHONE_DASHED, PHONE_DIGITS, "478.555.0199", "+1 478 555 0111", "1-478-555-0122", "+447700900123"]) {
      expect(scrubText(`call ${phone} now`)).toBe("call [Filtered] now");
    }
  });
});

describe("scrubTransactionEvent (static lifecycle transactions)", () => {
  it("scrubs the request metadata, root span data and child spans", () => {
    const event = scrubTransactionEvent({
      type: "transaction",
      transaction: `GET /admin/tickets/new?share=${SHARE_REF}`,
      request: errorEvent("/admin/tickets/new").request,
      contexts: {
        trace: {
          trace_id: TRACE_ID,
          span_id: SPAN_ID,
          data: {
            "url.full": `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
            "http.request.header.cookie": SHARE_COOKIE,
            "client.address": IP,
          },
        },
        nextjs: { request_path: `/admin/tickets/new?share=${SHARE_REF}` },
      },
      spans: [
        {
          span_id: SPAN_ID,
          trace_id: TRACE_ID,
          description: `POST /api/admin/clients/${ORG}/phones?x=${PHONE}`,
          data: { "http.request.body": JSON.stringify({ phone: PHONE }), "url.query": `?phone=${PHONE}` },
        },
      ],
    });
    expectClean(event);
    expect(event.contexts.trace.trace_id).toBe(TRACE_ID);
    expect(event.contexts.trace.data).toEqual({ "url.full": "https://www.kygrsolutions.com/admin/tickets/new" });
    expect(event.spans[0].description).toBe(`POST /api/admin/clients/${ORG}/phones`);
    expect(event.spans[0].data).toEqual({});
  });
});

describe("scrubSpan (beforeSendSpan)", () => {
  for (const route of ROUTES) {
    it(`scrubs a streamed segment span for ${route}`, () => {
      const span = scrubSpan({
        trace_id: TRACE_ID,
        span_id: SPAN_ID,
        name: `POST ${route}?share=${SHARE_REF}`,
        is_segment: true,
        status: "ok",
        start_timestamp: 1,
        attributes: {
          "sentry.segment.name": `POST ${route}?share=${SHARE_REF}`,
          "sentry.segment.id": SPAN_ID,
          "url.full": `https://www.kygrsolutions.com${route}?share=${SHARE_REF}`,
          "url.query": `share=${SHARE_REF}`,
          "http.request.header.cookie": SHARE_COOKIE,
          "http.request.header.user_agent": "Mozilla/5.0 test",
          "http.request.body.size": 99,
          "client.address": IP,
          "user.ip_address": IP,
          "user_agent.original": "Mozilla/5.0 test",
          "custom.note": { value: `sent to ${PHONE}`, type: "string" },
          "http.response.status_code": 200,
        },
      });
      expectClean(span);
      expect(span.trace_id).toBe(TRACE_ID);
      expect(span.span_id).toBe(SPAN_ID);
      expect(span.name).toBe(`POST ${route}`);
      expect(span.attributes).toEqual({
        "sentry.segment.name": `POST ${route}`,
        "sentry.segment.id": SPAN_ID,
        "url.full": `https://www.kygrsolutions.com${route}`,
        "custom.note": { value: "sent to [Filtered]", type: "string" },
        "http.response.status_code": 200,
      });
    });
  }

  it("scrubs a static span (description and data)", () => {
    const span = scrubSpan({
      span_id: SPAN_ID,
      trace_id: TRACE_ID,
      description: `GET /admin/tickets/new?share=${SHARE_REF}`,
      data: { "http.target": `/admin/tickets/new?share=${SHARE_REF}`, "http.query": `share=${SHARE_REF}` },
    });
    expectClean(span);
    expect(span).toEqual({
      span_id: SPAN_ID,
      trace_id: TRACE_ID,
      description: "GET /admin/tickets/new",
      data: { "http.target": "/admin/tickets/new" },
    });
  });
});

describe("scrubBreadcrumb (beforeBreadcrumb)", () => {
  it("strips URLs and redacts text", () => {
    const crumb = scrubBreadcrumb({
      category: "navigation",
      message: `Navigated to /admin/tickets/new?share=${SHARE_REF}`,
      data: { from: "/admin", to: `/admin/tickets/new?share=${SHARE_REF}`, phone: PHONE },
    });
    expectClean(crumb);
    expect(crumb.data.to).toBe("/admin/tickets/new");
    expect(crumb.message).toBe("Navigated to /admin/tickets/new");
  });
});

describe("sentryPrivacyOptions", () => {
  it("is default-deny and pins the trace lifecycle", () => {
    expect(ignoreAllRequestBodies()).toBe(true);
    expect(sentryPrivacyOptions.traceLifecycle).toBe("stream");
    expect(SENTRY_TRACE_LIFECYCLE).toBe("stream");
    expect(SENTRY_DATA_COLLECTION).toMatchObject({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    });
    expect(sentryPrivacyOptions).not.toHaveProperty("beforeSendTransaction");
  });
});

describe("the real SDK pipeline (@sentry/core 11.21)", () => {
  it("sends no personal data in error or span envelopes", async () => {
    const sent: string[] = [];
    const client = new ServerRuntimeClient({
      dsn: "https://public@o0.ingest.sentry.io/0",
      tracesSampleRate: 1,
      stackParser: createStackParser(),
      integrations: [requestDataIntegration(), sentryPrivacyIntegration()],
      transport: (options) =>
        createTransport(options, async (request) => {
          sent.push(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body));
          return { statusCode: 200 };
        }),
      ...sentryPrivacyOptions,
    });
    setCurrentClient(client);
    client.init();

    // The lifecycle the client resolved is the pinned one, even if the env says otherwise.
    expect(client.getOptions().traceLifecycle).toBe("stream");
    expect(client.getDataCollectionOptions().urlQueryParams).toBe(false);

    const route = `/api/admin/clients/${ORG}/phones`;
    const normalizedRequest = {
      url: `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
      method: "POST",
      query_string: `share=${SHARE_REF}`,
      headers: {
        cookie: `session=${SESSION}; ${SHARE_COOKIE}`,
        "x-forwarded-for": IP,
        "user-agent": "Mozilla/5.0 test",
      },
      cookies: { session: SESSION },
      data: JSON.stringify({ phone: PHONE, body: CLIENT_TEXT }),
    };

    await withIsolationScope(async (isolationScope) => {
      isolationScope.setSDKProcessingMetadata({ normalizedRequest, ipAddress: IP });
      isolationScope.setUser({ id: "user-1", ip_address: IP });
      withScope((scope) => {
        scope.setContext("nextjs", { request_path: `/admin/tickets/new?share=${SHARE_REF}`, router_path: "/admin/tickets/new" });
        scope.addBreadcrumb({ category: "fetch", data: { url: `${route}?phone=${PHONE}` } });
        scope.setExtra("from", PHONE_LOCAL);
        getCurrentScope().captureException(new Error(`Number ${PHONE} is saved to another client`));
      });
      startSpan(
        {
          name: `POST ${route}?share=${SHARE_REF}`,
          attributes: {
            "url.full": `https://www.kygrsolutions.com${route}?share=${SHARE_REF}`,
            "http.request.header.cookie": SHARE_COOKIE,
            "client.address": IP,
            "custom.note": `sent to ${PHONE}`,
          },
        },
        () => {
          startSpan({ name: `fetch ${route}?phone=${PHONE}` }, () => undefined);
        },
      );
      expect(getIsolationScope()).toBe(isolationScope);
    });

    await client.flush(2000);
    const payload = sent.join("\n");
    expect(payload).toContain("is saved to another client");
    expect(payload).toContain('"type":"span"');
    expect(payload).toContain(`POST ${route}`);
    // The envelope header's DSC keeps the route but not its query.
    expect(payload).toContain(`"transaction":"POST ${route}"`);
    expectClean(payload);
    await client.close();
  });
});

describe("continued traces and socket attributes", () => {
  it("scrubs a DSC frozen from incoming baggage and drops local socket attributes", async () => {
    const sent: string[] = [];
    const client = new ServerRuntimeClient({
      dsn: "https://public@o0.ingest.sentry.io/0",
      tracesSampleRate: 1,
      stackParser: createStackParser(),
      integrations: [sentryPrivacyIntegration()],
      transport: (options) =>
        createTransport(options, async (request) => {
          sent.push(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body));
          return { statusCode: 200 };
        }),
      ...sentryPrivacyOptions,
    });
    setCurrentClient(client);
    client.init();

    const baggage = [
      `sentry-trace_id=${TRACE_ID}`,
      "sentry-public_key=public",
      "sentry-sampled=true",
      "sentry-sample_rand=0.25",
      `sentry-transaction=${encodeURIComponent(`GET /sms?phone=${PHONE}`)}`,
      `sentry-note=${encodeURIComponent(CLIENT_TEXT)}`,
    ].join(",");
    continueTrace({ sentryTrace: `${TRACE_ID}-${SPAN_ID}-1`, baggage }, () => {
      startSpan(
        {
          name: "GET /sms",
          attributes: {
            "network.local.address": IP,
            "network.local.port": 443,
            "network.peer.port": 51234,
            "net.host.ip": IP,
          },
        },
        () => {
          getCurrentScope().captureException(new Error("continued trace error"));
        },
      );
    });

    await client.flush(2000);
    const payload = sent.join("\n");
    expect(payload).toContain("continued trace error");
    expect(payload).toContain('"transaction":"GET /sms"');
    expect(payload).toContain('"sample_rand":"0.25"');
    expect(payload).not.toContain("network.local");
    expect(payload).not.toContain("network.peer.port");
    expect(payload).not.toContain("net.host");
    expectClean(payload);
    await client.close();
  });

  it("scrubEnvelopeHeader drops unknown DSC keys and the transaction query", () => {
    const envelope = [
      {
        trace: {
          trace_id: TRACE_ID,
          transaction: `GET /admin/tickets/new?share=${SHARE_REF}`,
          note: CLIENT_TEXT,
        },
      },
      [],
    ];
    scrubEnvelopeHeader(envelope);
    expect(envelope[0]).toEqual({ trace: { trace_id: TRACE_ID, transaction: "GET /admin/tickets/new" } });
  });
});
