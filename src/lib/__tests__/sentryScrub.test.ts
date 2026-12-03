import { describe, expect, it } from "vitest";
import {
  ignoreSensitiveRequestBody,
  isSensitiveUrl,
  isSmsConsentUrl,
  isSmsFormUrl,
  scrubSensitiveEvent,
  scrubSensitiveSpan,
} from "@/lib/sentryScrub";

// Dummy form data only.
const PHONE = "+14785550123";
const PHONE_LOCAL = "(478) 555-0123";
const NAME = "Test Visitor";

function smsConsentEvent() {
  return {
    event_id: "abc",
    message: "boom",
    transaction: "POST /api/sms-consent",
    request: {
      url: "https://www.kygrsolutions.com/api/sms-consent?ref=x",
      method: "POST",
      data: {
        name: NAME,
        phone: PHONE_LOCAL,
        consent: "on",
        consentVersion: "sms-consent-v2-2026-12-02",
      },
      cookies: { session: "secret-cookie" },
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-real-ip": "203.0.113.9",
        cookie: "session=secret-cookie",
      },
      query_string: "phone=" + encodeURIComponent(PHONE),
    },
    user: { ip_address: "203.0.113.9" },
    contexts: { nextjs: { request_path: "/api/sms-consent", router_path: "/api/sms-consent" } },
  };
}

function assertNoFormData(value: unknown) {
  const text = JSON.stringify(value);
  for (const needle of [
    PHONE,
    PHONE_LOCAL,
    "4785550123",
    NAME,
    "consentVersion",
    '"consent"',
    "secret-cookie",
    "203.0.113.9",
    "ref=x",
  ]) {
    expect(text).not.toContain(needle);
  }
}

describe("isSmsConsentUrl", () => {
  it.each([
    "/api/sms-consent",
    "/api/sms-consent/",
    "/api/sms-consent?x=1",
    "https://www.kygrsolutions.com/api/sms-consent",
    "http://localhost:3000/API/SMS-CONSENT#frag",
  ])("matches %s", (url) => {
    expect(isSmsConsentUrl(url)).toBe(true);
    expect(ignoreSensitiveRequestBody(url)).toBe(true);
  });

  it.each(["/api/contact", "/sms", "/api/sms-consent-extra", "/api/sms", "", undefined, 42])(
    "does not match %s",
    (url) => {
      expect(isSmsConsentUrl(url)).toBe(false);
    },
  );
});

describe("isSmsFormUrl", () => {
  it.each([
    "/sms",
    "/sms/",
    "/sms?status=checked",
    "https://www.kygrsolutions.com/sms?x=1#y",
    "/api/sms-consent",
  ])("matches %s", (url) => {
    expect(isSmsFormUrl(url)).toBe(true);
    expect(ignoreSensitiveRequestBody(url)).toBe(true);
  });

  it.each(["/", "/smsx", "/sms/other", "/privacy", "", undefined])("does not match %s", (url) => {
    expect(isSmsFormUrl(url)).toBe(false);
  });
});

describe("scrubSensitiveEvent", () => {
  it("removes cookies, headers, query, and IP for the /sms page", () => {
    const event = scrubSensitiveEvent({
      transaction: "GET /sms",
      request: {
        url: "https://www.kygrsolutions.com/sms?status=checked",
        cookies: { sms_form_notice: "submitted" },
        headers: { "x-sms-form-notice": "submitted", cookie: "sms_form_notice=submitted" },
        query_string: "status=checked",
      },
      user: { ip_address: "203.0.113.9" },
    });
    expect(event.request).toEqual({ url: "https://www.kygrsolutions.com/sms" });
    expect(JSON.stringify(event)).not.toMatch(/checked|submitted|203\.0\.113\.9/);
  });

  it("removes the form body, cookies, headers, query, and IP for /api/sms-consent", () => {
    const event = scrubSensitiveEvent(smsConsentEvent());

    expect(event.request).toEqual({
      url: "https://www.kygrsolutions.com/api/sms-consent",
      method: "POST",
    });
    expect(event.user).toEqual({});
    // Non-request fields are untouched.
    expect(event.message).toBe("boom");
    expect(event.transaction).toBe("POST /api/sms-consent");
    assertNoFormData(event);
  });

  it("matches on the Next.js request context or transaction when request.url is missing", () => {
    const byContext = smsConsentEvent();
    delete (byContext.request as { url?: string }).url;
    byContext.transaction = "";
    assertNoFormData(scrubSensitiveEvent(byContext));

    const byTransaction = smsConsentEvent();
    delete (byTransaction.request as { url?: string }).url;
    byTransaction.contexts = { nextjs: {} as never };
    assertNoFormData(scrubSensitiveEvent(byTransaction));
  });

  it("handles a urlencoded string body", () => {
    const event = smsConsentEvent();
    (event.request as { data: unknown }).data =
      `name=Test+Visitor&phone=${encodeURIComponent(PHONE_LOCAL)}&consent=on&consentVersion=v`;
    assertNoFormData(scrubSensitiveEvent(event));
  });

  it("leaves events for other routes unchanged", () => {
    const original = {
      transaction: "POST /api/contact",
      request: {
        url: "https://www.kygrsolutions.com/api/contact?x=1",
        data: { name: "Someone", message: "hello" },
        cookies: { a: "b" },
        headers: { "content-type": "application/json" },
        query_string: "x=1",
      },
      user: { ip_address: "198.51.100.1" },
      contexts: { nextjs: { request_path: "/api/contact" } },
    };
    const event = structuredClone(original);
    expect(scrubSensitiveEvent(event)).toEqual(original);
  });

  it("leaves events with no request at all unchanged", () => {
    const event = { message: "plain", user: { ip_address: "198.51.100.1" } };
    expect(scrubSensitiveEvent(structuredClone(event))).toEqual(event);
  });
});

describe("scrubSensitiveSpan", () => {
  it("removes body, header, cookie, query, and IP attributes from /api/sms-consent spans", () => {
    const span = scrubSensitiveSpan({
      name: "POST /api/sms-consent",
      attributes: {
        "http.request.method": "POST",
        "url.full": "https://www.kygrsolutions.com/api/sms-consent?ref=x",
        "url.query": "ref=x",
        "http.request.body.data": JSON.stringify({ name: NAME, phone: PHONE, consent: true }),
        "http.request.header.cookie": "session=secret-cookie",
        "http.request.header.x_real_ip": "203.0.113.9",
        "user.ip_address": "203.0.113.9",
        "http.response.status_code": 200,
      },
    });

    expect(span.attributes).toEqual({
      "http.request.method": "POST",
      "url.full": "https://www.kygrsolutions.com/api/sms-consent",
      "http.response.status_code": 200,
    });
    assertNoFormData(span);
  });

  it("matches a span by its URL attribute and scrubs static-lifecycle span data", () => {
    const span = scrubSensitiveSpan({
      description: "handler",
      data: {
        "url.path": "/api/sms-consent",
        "http.request.body.data": `phone=${PHONE}`,
      },
    });
    expect(span.data).toEqual({ "url.path": "/api/sms-consent" });
  });

  it("removes query, cookie, and header attributes from /sms page spans", () => {
    const span = scrubSensitiveSpan({
      name: "GET /sms",
      attributes: {
        "url.full": "https://www.kygrsolutions.com/sms?status=checked",
        "http.target": "/sms?status=checked",
        "url.query": "status=checked",
        "http.request.header.cookie": "sms_form_notice=submitted",
        "http.request.header.x_sms_form_notice": "submitted",
      },
    });
    expect(span.attributes).toEqual({
      "url.full": "https://www.kygrsolutions.com/sms",
      "http.target": "/sms",
    });
  });

  it("leaves spans for other routes unchanged", () => {
    const original = {
      name: "POST /api/contact",
      attributes: {
        "url.full": "https://www.kygrsolutions.com/api/contact?x=1",
        "http.request.body.data": '{"message":"hello"}',
        "http.request.header.cookie": "a=b",
      },
    };
    expect(scrubSensitiveSpan(structuredClone(original))).toEqual(original);
  });
});

// Synthetic client data for the texting and share routes.
const CLIENT_PHONE = "+14785550188";
const CLIENT_TEXT = "Synthetic client text: please swap the hero image";
const SHARE_COOKIE_VALUE = "eyJyZWYiOiJhYmMiLCJ0ZXh0IjoiU3ludGhldGljIn0";
const SHARE_REF = "0123456789abcdef0123456789abcdef";

function assertNoClientData(value: unknown) {
  const text = JSON.stringify(value);
  for (const needle of [
    CLIENT_PHONE,
    encodeURIComponent(CLIENT_PHONE),
    "4785550188",
    CLIENT_TEXT,
    encodeURIComponent(CLIENT_TEXT),
    "swap the hero",
    SHARE_COOKIE_VALUE,
    SHARE_REF,
    "203.0.113.9",
    "twilio-signature-value",
  ]) {
    expect(text).not.toContain(needle);
  }
}

describe("isSensitiveUrl", () => {
  it.each([
    "/api/twilio/sms",
    "https://www.kygrsolutions.com/api/twilio/sms?x=1",
    "/api/share-target",
    "/admin/tickets/new",
    `/admin/tickets/new?share=${SHARE_REF}`,
    "/api/admin/tickets/logged",
    "/api/admin/tickets/logged/suggest",
    "/sms",
    "/api/sms-consent",
  ])("matches %s", (url) => {
    expect(isSensitiveUrl(url)).toBe(true);
    expect(ignoreSensitiveRequestBody(url)).toBe(true);
  });

  it.each(["/api/twilio", "/api/twilio/sms/x", "/admin/tickets", "/admin/tickets/123", "/api/contact"])(
    "does not match %s",
    (url) => {
      expect(isSensitiveUrl(url)).toBe(false);
      expect(ignoreSensitiveRequestBody(url)).toBe(false);
    },
  );
});

describe("texting and share routes", () => {
  it("strips the Twilio webhook's form body, signature, query, and IP from error events", () => {
    const event = scrubSensitiveEvent({
      message: "boom",
      transaction: "POST /api/twilio/sms",
      request: {
        url: `https://www.kygrsolutions.com/api/twilio/sms?From=${encodeURIComponent(CLIENT_PHONE)}`,
        data: `From=${encodeURIComponent(CLIENT_PHONE)}&Body=${encodeURIComponent(CLIENT_TEXT)}&MessageSid=SM1`,
        headers: { "x-twilio-signature": "twilio-signature-value", "x-real-ip": "203.0.113.9" },
        cookies: {},
        query_string: `From=${encodeURIComponent(CLIENT_PHONE)}`,
      },
      user: { ip_address: "203.0.113.9" },
      contexts: { nextjs: { request_path: "/api/twilio/sms" } },
    });
    expect(event.request).toEqual({ url: "https://www.kygrsolutions.com/api/twilio/sms" });
    expect(event.message).toBe("boom");
    assertNoClientData(event);
  });

  it("strips the Twilio webhook's body and query from spans, matched by URL attribute", () => {
    const span = scrubSensitiveSpan({
      name: "POST",
      attributes: {
        "http.request.method": "POST",
        "http.target": `/api/twilio/sms?From=${encodeURIComponent(CLIENT_PHONE)}`,
        "http.request.body.data": JSON.stringify({ From: CLIENT_PHONE, Body: CLIENT_TEXT }),
        "http.request.header.x_twilio_signature": "twilio-signature-value",
        "client.address": "203.0.113.9",
        "http.response.status_code": 200,
      },
    });
    expect(span.attributes).toEqual({
      "http.request.method": "POST",
      "http.target": "/api/twilio/sms",
      "http.response.status_code": 200,
    });
    assertNoClientData(span);
  });

  it("strips the shared text from /api/share-target events and spans", () => {
    const event = scrubSensitiveEvent({
      transaction: "POST /api/share-target",
      request: {
        url: "https://www.kygrsolutions.com/api/share-target",
        data: { text: CLIENT_TEXT, title: CLIENT_PHONE },
        headers: { "content-type": "multipart/form-data" },
      },
    });
    assertNoClientData(event);

    const span = scrubSensitiveSpan({
      name: "POST /api/share-target",
      attributes: {
        "http.request.body.data": `text=${encodeURIComponent(CLIENT_TEXT)}`,
        "url.path": "/api/share-target",
      },
    });
    expect(span.attributes).toEqual({ "url.path": "/api/share-target" });
    assertNoClientData(span);
  });

  it("strips the handoff cookie and ?share= query from quick-add page events", () => {
    const event = scrubSensitiveEvent({
      transaction: `GET /admin/tickets/new?share=${SHARE_REF}`,
      request: {
        url: `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
        cookies: { kygr_share_0: SHARE_COOKIE_VALUE, "sb-auth": "x" },
        headers: { cookie: `kygr_share_0=${SHARE_COOKIE_VALUE}; sb-auth=x` },
        query_string: `share=${SHARE_REF}`,
      },
    });
    expect(event.transaction).toBe("GET /admin/tickets/new");
    expect(event.request).toEqual({ url: "https://www.kygrsolutions.com/admin/tickets/new" });
    assertNoClientData(event);
  });

  it("strips the query from quick-add span names and descriptions", () => {
    const span = scrubSensitiveSpan({
      name: `GET /admin/tickets/new?share=${SHARE_REF}`,
      description: `GET /admin/tickets/new?share=${SHARE_REF}`,
      attributes: {
        "url.full": `https://www.kygrsolutions.com/admin/tickets/new?share=${SHARE_REF}`,
        "http.request.header.cookie": `kygr_share_0=${SHARE_COOKIE_VALUE}`,
      },
    });
    expect(span.name).toBe("GET /admin/tickets/new");
    expect(span.description).toBe("GET /admin/tickets/new");
    expect(span.attributes).toEqual({ "url.full": "https://www.kygrsolutions.com/admin/tickets/new" });
    assertNoClientData(span);
  });

  it("strips the logged-ticket post body", () => {
    const span = scrubSensitiveSpan({
      name: "POST /api/admin/tickets/logged",
      attributes: { "http.request.body.data": JSON.stringify({ body: CLIENT_TEXT }) },
    });
    assertNoClientData(span);
  });

  it("blanks the handoff cookie wherever it appears, on any route", () => {
    const event = scrubSensitiveEvent({
      message: "render failed",
      transaction: "GET /admin/tickets",
      request: {
        url: "https://www.kygrsolutions.com/admin/tickets",
        cookies: { kygr_share_1: SHARE_COOKIE_VALUE, other: "kept" },
        headers: { cookie: `a=1; kygr_share_0=${SHARE_COOKIE_VALUE}; b=2` },
      },
      extra: { note: `saw kygr_share_2=${SHARE_COOKIE_VALUE}` },
      breadcrumbs: [{ message: `cookie kygr_share_0=${SHARE_COOKIE_VALUE}` }],
    } as Parameters<typeof scrubSensitiveEvent>[0]);
    assertNoClientData(event);
    expect(event.request?.cookies).toEqual({ kygr_share_1: "[Filtered]", other: "kept" });
    expect(event.request?.headers).toEqual({ cookie: "a=1; kygr_share_0=[Filtered]; b=2" });
    expect(event.request?.url).toBe("https://www.kygrsolutions.com/admin/tickets");

    const span = scrubSensitiveSpan({
      name: "middleware GET",
      description: `GET /login?next=x kygr_share_0=${SHARE_COOKIE_VALUE}`,
      attributes: { "http.request.header.cookie": `kygr_share_0=${SHARE_COOKIE_VALUE}; a=b` },
    });
    assertNoClientData(span);
    expect(span.attributes).toEqual({ "http.request.header.cookie": "kygr_share_0=[Filtered]; a=b" });
  });
});
