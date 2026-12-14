// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { CONSULT_CALL_URL, EMAIL_HREF, PHONE_HREF } from "@/data/contact";
import {
  websiteCostGaFaqs,
  websiteCostGaH1,
  websiteCostSources,
} from "@/data/websiteCostGeorgia";

vi.mock("motion/react", () => import("@/test/motionMock"));
vi.mock("next/navigation", () => ({
  usePathname: () => "/website-cost-georgia",
}));
vi.mock("@/lib/analytics", () => ({
  trackBookCallClick: vi.fn(),
  trackPhoneClick: vi.fn(),
  trackEmailClick: vi.fn(),
  trackMessageClick: vi.fn(),
}));

import {
  trackBookCallClick,
  trackEmailClick,
  trackMessageClick,
  trackPhoneClick,
} from "@/lib/analytics";
import WebsiteCostGeorgiaClient from "../WebsiteCostGeorgiaClient";
import WebsiteCostGeorgiaPage from "../page";

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

// Every dollar figure on the page must be one of the cited third-party
// numbers. A KYGR price, or a competitor's package price, fails here.
const CITED_AMOUNTS = new Set([
  "$17",
  "$19",
  "$25",
  "$29",
  "$50",
  "$150",
  "$500",
  "$2,000",
  "$5,000",
  "$10,000",
  "$50,000",
]);

function pageText() {
  const { container } = render(<WebsiteCostGeorgiaClient />);
  return { container, text: container.textContent ?? "" };
}

describe("/website-cost-georgia page", () => {
  it("has the brief's H1 as its only H1", () => {
    const { container } = pageText();
    const h1s = container.querySelectorAll("h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent(websiteCostGaH1);
  });

  it("shows only cited third-party dollar amounts", () => {
    const { text } = pageText();
    const amounts = text.match(/\$[\d,]+/g) ?? [];
    expect(amounts.length).toBeGreaterThan(0);
    for (const amount of amounts) {
      expect(CITED_AMOUNTS.has(amount), amount).toBe(true);
    }
  });

  it("labels the ranges as other firms' numbers and cites each source", () => {
    const { container, text } = pageText();
    expect(text).toMatch(/not my prices/i);
    for (const source of Object.values(websiteCostSources)) {
      expect(container.querySelector(`a[href="${source.url}"]`)).not.toBeNull();
    }
  });

  it("names no competitors and none of their package prices", () => {
    const { text } = pageText();
    expect(text).not.toMatch(
      /War-?Buck|Brand Boosters|Skald|DRVN|GA Website Design|Website Build Co|Antler|Honest Treads|EJM/i,
    );
    expect(text).not.toMatch(/\$(297|97|499|79|1,499|1,475|3,499|6,500)\b/);
  });

  it("explains the pricing model and the no-lock-in handoff", () => {
    const { text } = pageText();
    expect(text).toMatch(/one-time build price/);
    expect(text).toMatch(/optional monthly retainer/);
    expect(text).toMatch(/through my Vercel account/);
    expect(text).toMatch(/hand over the domain and hosting/);
    expect(text).toMatch(/no lock-in/i);
  });

  it("stays in house style: no 'real-time', no 'we'", () => {
    const { text } = pageText();
    expect(text).not.toMatch(/real-?time/i);
    expect(text).not.toMatch(/\bwe('re| are| offer)\b/i);
  });

  it("does not call Lisa Dunn's site dual-MLS", () => {
    const { container } = pageText();
    const lisa = container.querySelector(
      'a[href="/projects/lisa-dunn-real-estate"]',
    )?.closest("article");
    expect(lisa).toBeTruthy();
    expect(lisa?.textContent).not.toMatch(/dual|Georgia MLS and|both MLS/i);
  });

  it("links to the pages the brief names", () => {
    const { container } = pageText();
    for (const href of [
      "/website-design-middle-georgia",
      "/services",
      "/idx",
      "/projects/lexisFreshSlateCleanings",
      "/projects/dexter-gordy-realtor",
      "/projects/lisa-dunn-real-estate",
      "/projects",
      "/contact",
    ]) {
      expect(container.querySelector(`a[href="${href}"]`), href).not.toBeNull();
    }
  });

  it("puts every FAQ in a native details/summary with its answer in the HTML", () => {
    const { container } = pageText();
    const details = container.querySelectorAll("details");
    expect(details).toHaveLength(websiteCostGaFaqs.length);
    websiteCostGaFaqs.forEach((faq, i) => {
      expect(details[i].querySelector("summary")).toHaveTextContent(
        faq.question,
      );
      expect(details[i]).toHaveTextContent(faq.answer);
    });
  });

  it("tracks Calendly, phone, email, and message clicks as cost_guide", () => {
    const { container } = pageText();
    const groups = [
      [CONSULT_CALL_URL, trackBookCallClick],
      [PHONE_HREF, trackPhoneClick],
      [EMAIL_HREF, trackEmailClick],
      ["/contact", trackMessageClick],
    ] as const;
    for (const [href, fn] of groups) {
      const links = container.querySelectorAll(`a[href="${href}"]`);
      expect(links.length, href).toBeGreaterThan(0);
      links.forEach((a) => fireEvent.click(a));
      expect(fn).toHaveBeenCalledTimes(links.length);
      for (const call of vi.mocked(fn).mock.calls) {
        expect(call).toEqual(["cost_guide"]);
      }
    }
  });

  it("labels the contact-form CTAs Send me a message", () => {
    pageText();
    const links = screen.getAllByRole("link", { name: "Send me a message" });
    expect(links.length).toBeGreaterThanOrEqual(2);
  });

  it("never nests a button inside a link", () => {
    const { container } = pageText();
    expect(container.querySelector("a button")).toBeNull();
  });
});

describe("/website-cost-georgia structured data", () => {
  function jsonLd() {
    const html = renderToString(<WebsiteCostGeorgiaPage />);
    const doc = new DOMParser().parseFromString(html, "text/html");
    return [
      ...doc.querySelectorAll('script[type="application/ld+json"]'),
    ].map((s) => JSON.parse(s.textContent ?? "{}"));
  }

  it("has FAQPage markup that matches the visible Q&A exactly", () => {
    const faq = jsonLd().find((d) => d["@type"] === "FAQPage");
    expect(faq).toBeTruthy();
    expect(faq.url).toBe("https://www.kygrsolutions.com/website-cost-georgia");
    expect(faq.mainEntity).toEqual(
      websiteCostGaFaqs.map((f) => ({
        "@type": "Question",
        name: f.question,
        acceptedAnswer: { "@type": "Answer", text: f.answer },
      })),
    );
  });

  it("has no priced Offer, address, or geo in any block", () => {
    const raw = JSON.stringify(jsonLd());
    expect(raw).not.toMatch(/"Offer"|"price"|priceSpecification/);
    expect(raw).not.toMatch(/streetAddress|"geo"|PostalAddress/);
  });
});
