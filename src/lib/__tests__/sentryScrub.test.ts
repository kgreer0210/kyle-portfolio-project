import { describe, expect, it } from "vitest";
import {
  ignoreSmsConsentRequestBody,
  isSmsConsentUrl,
  isSmsFormUrl,
  scrubSmsConsentEvent,
  scrubSmsConsentSpan,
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
    expect(ignoreSmsConsentRequestBody(url)).toBe(true);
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
    expect(ignoreSmsConsentRequestBody(url)).toBe(true);
  });

  it.each(["/", "/smsx", "/sms/other", "/privacy", "", undefined])("does not match %s", (url) => {
    expect(isSmsFormUrl(url)).toBe(false);
  });
});

describe("scrubSmsConsentEvent", () => {
  it("removes cookies, headers, query, and IP for the /sms page", () => {
    const event = scrubSmsConsentEvent({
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
    const event = scrubSmsConsentEvent(smsConsentEvent());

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
    assertNoFormData(scrubSmsConsentEvent(byContext));

    const byTransaction = smsConsentEvent();
    delete (byTransaction.request as { url?: string }).url;
    byTransaction.contexts = { nextjs: {} as never };
    assertNoFormData(scrubSmsConsentEvent(byTransaction));
  });

  it("handles a urlencoded string body", () => {
    const event = smsConsentEvent();
    (event.request as { data: unknown }).data =
      `name=Test+Visitor&phone=${encodeURIComponent(PHONE_LOCAL)}&consent=on&consentVersion=v`;
    assertNoFormData(scrubSmsConsentEvent(event));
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
    expect(scrubSmsConsentEvent(event)).toEqual(original);
  });

  it("leaves events with no request at all unchanged", () => {
    const event = { message: "plain", user: { ip_address: "198.51.100.1" } };
    expect(scrubSmsConsentEvent(structuredClone(event))).toEqual(event);
  });
});

describe("scrubSmsConsentSpan", () => {
  it("removes body, header, cookie, query, and IP attributes from /api/sms-consent spans", () => {
    const span = scrubSmsConsentSpan({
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
    const span = scrubSmsConsentSpan({
      description: "handler",
      data: {
        "url.path": "/api/sms-consent",
        "http.request.body.data": `phone=${PHONE}`,
      },
    });
    expect(span.data).toEqual({ "url.path": "/api/sms-consent" });
  });

  it("removes query, cookie, and header attributes from /sms page spans", () => {
    const span = scrubSmsConsentSpan({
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
    expect(scrubSmsConsentSpan(structuredClone(original))).toEqual(original);
  });
});
