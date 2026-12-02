// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import type { ReactElement } from "react";

const route = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock("@next/third-parties/google", () => ({ sendGAEvent: vi.fn() }));
// The /sms page reads the one-time notice middleware.ts passes in a header.
const incoming = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => incoming.headers }));

import PrivacyPage, { metadata as privacyMetadata } from "../privacy/page";
import TermsPage, { metadata as termsMetadata } from "../terms/page";
import SmsPage, { metadata as smsMetadata } from "../sms/page";
import Footer from "@/components/Footer";
import { SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "@/data/smsConsent";
import { NextRequest } from "next/server";
import { handleSmsPageRequest, SMS_FORM_NOTICE_HEADER } from "@/lib/smsFormNotice";

const HIDDEN_STYLE = /opacity:\s*0(?![.\d])|visibility:\s*hidden|display:\s*none/;

/** Server HTML only: what a browser shows with JavaScript disabled. */
function serverDocument(element: ReactElement, pathname: string) {
  route.pathname = pathname;
  const doc = document.implementation.createHTMLDocument("server");
  doc.body.innerHTML = renderToString(element);
  return doc;
}

function text(doc: Document) {
  return (doc.body.textContent ?? "").replace(/\s+/g, " ");
}

function expectNothingHidden(doc: Document) {
  for (const el of doc.querySelectorAll<HTMLElement>("[style]")) {
    expect(el.getAttribute("style")).not.toMatch(HIDDEN_STYLE);
  }
}

describe("/privacy", () => {
  it("renders the full policy in server HTML naming KYGR Solutions LLC", () => {
    const doc = serverDocument(<PrivacyPage />, "/privacy");
    const body = text(doc);
    expect(doc.querySelector("h1")?.textContent).toBe(
      "Privacy Policy — KYGR Solutions LLC",
    );
    expect(body).toContain("Effective: December 2, 2026");
    expect(body).toContain(
      "Mobile phone numbers and SMS opt-in data and consent will not be shared with, or sold to, any third parties or affiliates for marketing or promotional purposes.",
    );
    expect(
      [...doc.querySelectorAll("p > strong")].some(
        (el) =>
          el.textContent?.replace(/\s+/g, " ").trim() ===
          "Mobile phone numbers and SMS opt-in data and consent will not be shared with, or sold to, any third parties or affiliates for marketing or promotional purposes.",
      ),
    ).toBe(true);
    expect(body).toContain(
      "whether or not you check the consent box, we store a record of the submission",
    );
    expect(body).toContain(
      "We get an email notice with your name through our email provider (Resend). That notice never includes your mobile number, whether you checked the box, or the consent wording.",
    );
    expect(body).not.toContain("email a copy of that record");
    // Carrier rule (30932): general service-provider sharing excludes SMS
    // opt-in data, which goes only to the texting provider.
    expect(body).toContain(
      "Except for mobile phone numbers and text messaging opt-in data, which are excluded from this sharing, we share personal information only with service providers who help us operate our business (for example, hosting and email providers), or when required by law.",
    );
    expect(body).toContain(
      "Text messaging originator opt-in data and consent will not be shared with any third parties, except with the providers that deliver text messages for us (Twilio).",
    );
    expect(body).not.toContain("except as needed to deliver these services");
    expect(body).toContain(
      "Contact. KYGR Solutions LLC, 162 Amelia Drive, Byron, GA 31008 · kylegreer@kygrsolutions.com · Text (478) 777-5799",
    );
    expect(body).toContain(
      "Our site uses Google Analytics to understand traffic in aggregate, Sentry to diagnose errors, and Cloudflare Turnstile to block spam in the site's chat assistant. These services may collect device and usage information such as IP address and browser type.",
    );
    expect(doc.querySelector('a[href="sms:+14787775799"]')?.textContent).toBe(
      "(478) 777-5799",
    );
    expectNothingHidden(doc);
  });
});

describe("/terms", () => {
  it("renders the SMS program terms under #sms-terms", () => {
    const doc = serverDocument(<TermsPage />, "/terms");
    const body = text(doc);
    expect(doc.querySelector("h1")?.textContent).toBe(
      "Terms of Service — KYGR Solutions LLC",
    );
    expect(doc.getElementById("sms-terms")?.textContent).toBe("SMS Program Terms");
    // Same program scope as the /sms checkbox.
    const scope = "from Kyle at KYGR Solutions LLC about your support requests and project updates";
    expect(body).toContain(`Customer care text messages ${scope}`);
    expect(SMS_CONSENT_TEXT).toContain(
      "customer care text messages from Kyle at KYGR Solutions LLC at the mobile number provided, about my support requests and project updates.",
    );
    expect(body).toContain("These terms are governed by the laws of the State of Georgia.");
    expect(body).toContain(
      "Program: KYGR Solutions Client Support texts, sent by KYGR Solutions LLC from (478) 777-5799.",
    );
    expect(body).toContain("Frequency: Message frequency varies.");
    expect(body).toContain("Cost: Msg & data rates may apply.");
    expect(body).toContain("Opt out: Reply STOP at any time to stop all messages. Reply START to resume.");
    expect(body).toContain(
      "Help: Reply HELP to (478) 777-5799 or email kylegreer@kygrsolutions.com.",
    );
    expect(body).toContain("Carriers: Carriers are not liable for delayed or undelivered messages.");
    expect(doc.querySelector('a[href="/privacy"]')?.textContent).toBe("Privacy Policy");
    const bold = [...doc.querySelectorAll("#sms-terms + ul strong")].map((el) => el.textContent);
    expect(bold).toEqual(expect.arrayContaining(["STOP", "START", "HELP"]));
    expectNothingHidden(doc);
  });
});

describe("/sms", () => {
  async function smsDocument(notice?: string) {
    incoming.headers = new Headers(notice ? { [SMS_FORM_NOTICE_HEADER]: notice } : {});
    const page = await SmsPage();
    return serverDocument(page, "/sms");
  }

  it("renders the opt-in form in server HTML with an unchecked, optional consent box", async () => {
    const doc = await smsDocument();
    expect(doc.querySelector("h1")?.textContent).toBe("Get project updates by text");
    expect(text(doc)).toContain(
      "Existing KYGR Solutions clients can text the KYGR Solutions LLC support line at (478) 777-5799 for website and app requests.",
    );
    expect(doc.querySelector('a[href="sms:+14787775799"]')?.textContent).toBe(
      "(478) 777-5799",
    );

    const form = doc.querySelector("form")!;
    expect(form.getAttribute("method")).toBe("post");
    expect(form.getAttribute("action")).toBe("/api/sms-consent");

    const name = doc.querySelector<HTMLInputElement>('input[name="name"]')!;
    const phone = doc.querySelector<HTMLInputElement>('input[name="phone"]')!;
    expect(name.required).toBe(true);
    expect(phone.type).toBe("tel");
    expect(phone.required).toBe(true);

    const checkbox = doc.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.name).toBe("consent");
    expect(checkbox.hasAttribute("checked")).toBe(false);
    expect(checkbox.hasAttribute("required")).toBe(false);
    expect(doc.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);

    const label = doc.querySelector(`label[for="${checkbox.id}"]`)!;
    expect(label.textContent?.replace(/\s+/g, " ")).toBe(SMS_CONSENT_TEXT);
    const links = [...label.querySelectorAll("a")].map((a) => [
      a.textContent,
      a.getAttribute("href"),
    ]);
    expect(links).toEqual([
      ["Terms", "/terms#sms-terms"],
      ["Privacy Policy", "/privacy"],
    ]);

    // The no-JavaScript post carries the consent version shown. The server
    // owns the stored page URL, so there's no pageUrl field.
    const hidden = [...doc.querySelectorAll<HTMLInputElement>('input[type="hidden"]')];
    expect(hidden.map((input) => [input.name, input.value])).toEqual([
      ["consentVersion", SMS_CONSENT_VERSION],
    ]);

    expect(doc.querySelector('button[type="submit"]')?.textContent).toBe("Submit");
    expectNothingHidden(doc);
  });

  it("shows the outcome after a form post without JavaScript", async () => {
    // One neutral confirmation for checked and unchecked posts alike.
    const done = await smsDocument("submitted");
    expect(done.querySelector('[role="status"]')?.textContent).toBe(
      "Thanks, I got your info. If you ever texted STOP to (478) 777-5799, text START to that number to turn texts back on.",
    );
    expect(done.querySelector("form")).toBeNull();
    // The old query-string states mean nothing now.
    for (const old of ["checked", "unchecked", "stopped", "bogus"]) {
      const doc = await smsDocument(old);
      expect(doc.querySelector('[role="status"]')).toBeNull();
      expect(doc.querySelector('[role="alert"]')).toBeNull();
      expect(doc.querySelector("form")).not.toBeNull();
    }
    const stale = await smsDocument("stale");
    expect(stale.querySelector('[role="alert"]')?.textContent).toBe(
      "This page has changed since you opened it. Please reload it and submit again.",
    );
    const invalid = await smsDocument("invalid");
    expect(invalid.querySelector("form")).not.toBeNull();
    expect(invalid.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("renders the confirmation once: the cookie is cleared after the first load", async () => {
    const cookies = new Map([["sms_form_notice", "submitted"]]);
    async function load() {
      const request = new NextRequest("https://www.kygrsolutions.com/sms", {
        headers: cookies.size
          ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }
          : {},
      });
      const response = handleSmsPageRequest(request);
      // Apply what the browser would: Max-Age=0 removes the cookie.
      const setCookie = response.headers.get("set-cookie");
      if (setCookie?.startsWith("sms_form_notice=;") && setCookie.includes("Max-Age=0")) {
        cookies.delete("sms_form_notice");
      }
      const notice = response.headers.get(`x-middleware-request-${SMS_FORM_NOTICE_HEADER}`);
      return smsDocument(notice ?? undefined);
    }

    const first = await load();
    expect(text(first)).toContain("Thanks, I got your info.");
    expect(first.querySelector("form")).toBeNull();

    const reload = await load();
    expect(text(reload)).not.toContain("Thanks, I got your info.");
    expect(reload.querySelector("form")).not.toBeNull();
  });
});

describe("page metadata", () => {
  it.each([
    ["/privacy", privacyMetadata, "Privacy Policy"],
    ["/terms", termsMetadata, "Terms of Service"],
    ["/sms", smsMetadata, "Text Updates"],
  ])("%s has a title, description, and self canonical", (path, metadata, title) => {
    expect(metadata.title).toBe(title);
    expect(String(metadata.description).length).toBeGreaterThan(50);
    expect(metadata.alternates?.canonical).toBe(path);
    expect(metadata.robots).toBeUndefined();
  });
});

describe("footer", () => {
  it("shows the legal name and links in server HTML, with no hidden reveal", () => {
    const doc = serverDocument(<Footer />, "/");
    expect(text(doc)).toContain("© 2026 KYGR Solutions LLC");
    const links = [...doc.querySelectorAll('nav[aria-label="Legal"] a')].map((a) => [
      a.textContent,
      a.getAttribute("href"),
    ]);
    expect(links).toEqual([
      ["Privacy Policy", "/privacy"],
      ["Terms", "/terms"],
      ["Text Updates", "/sms"],
    ]);
    expectNothingHidden(doc);
  });
});
