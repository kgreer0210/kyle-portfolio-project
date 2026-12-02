import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  handleSmsPageRequest,
  parseSmsFormNotice,
  SMS_FORM_NOTICE_HEADER,
  smsFormNoticeClearCookie,
  smsFormNoticeSetCookie,
} from "@/lib/smsFormNotice";

const PAGE = "https://www.kygrsolutions.com/sms";

// Next.js forwards middleware request-header overrides as x-middleware-request-*.
function forwardedNotice(response: Response): string | null {
  return response.headers.get(`x-middleware-request-${SMS_FORM_NOTICE_HEADER}`);
}

function pageRequest(headers: Record<string, string> = {}) {
  return new NextRequest(PAGE, { headers });
}

describe("notice cookie", () => {
  it("uses only Safari-safe attributes and carries no personal data", () => {
    const value = smsFormNoticeSetCookie("submitted", "https://www.kygrsolutions.com/api/sms-consent");
    expect(value).toBe(
      "sms_form_notice=submitted; Path=/sms; Max-Age=60; HttpOnly; Secure; SameSite=Lax",
    );
    // No Domain (host-only), no Partitioned or Priority, no Expires date to parse.
    expect(value).not.toMatch(/Domain=|Partitioned|Priority|Expires=|SameSite=None/i);
    expect(value.split(";")[0]).toBe("sms_form_notice=submitted");
  });

  it("clears with the same path and attributes", () => {
    expect(smsFormNoticeClearCookie(PAGE)).toBe(
      "sms_form_notice=; Path=/sms; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    );
    expect(smsFormNoticeClearCookie("http://localhost:3000/sms")).toBe(
      "sms_form_notice=; Path=/sms; Max-Age=0; HttpOnly; SameSite=Lax",
    );
  });

  it("parses only known notices", () => {
    expect(parseSmsFormNotice("submitted")).toBe("submitted");
    expect(parseSmsFormNotice("stale")).toBe("stale");
    for (const value of ["checked", "unchecked", "", null, undefined, "Pat"]) {
      expect(parseSmsFormNotice(value)).toBeUndefined();
    }
  });
});

describe("handleSmsPageRequest", () => {
  it("passes the notice to the page once and clears the cookie", () => {
    const first = handleSmsPageRequest(pageRequest({ cookie: "sms_form_notice=submitted" }));
    expect(forwardedNotice(first)).toBe("submitted");
    expect(first.headers.get("set-cookie")).toBe(
      "sms_form_notice=; Path=/sms; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    );

    // The browser dropped the cookie, so a reload shows the plain form.
    const reload = handleSmsPageRequest(pageRequest());
    expect(forwardedNotice(reload)).toBeNull();
    expect(reload.headers.get("set-cookie")).toBeNull();
  });

  it("clears an unknown cookie value without passing it on", () => {
    const response = handleSmsPageRequest(pageRequest({ cookie: "sms_form_notice=checked" }));
    expect(forwardedNotice(response)).toBeNull();
    expect(response.headers.get("set-cookie")).toMatch(/^sms_form_notice=; /);
  });

  it("never trusts a notice header sent by the client", () => {
    const response = handleSmsPageRequest(pageRequest({ [SMS_FORM_NOTICE_HEADER]: "submitted" }));
    expect(forwardedNotice(response)).toBeNull();
  });

  it("leaves the cookie alone for prefetches", () => {
    const response = handleSmsPageRequest(
      pageRequest({ cookie: "sms_form_notice=submitted", "next-router-prefetch": "1" }),
    );
    expect(forwardedNotice(response)).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
