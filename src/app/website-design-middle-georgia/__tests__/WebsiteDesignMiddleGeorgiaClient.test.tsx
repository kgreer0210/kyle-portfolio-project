// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CONSULT_CALL_URL, EMAIL_HREF, PHONE_HREF } from "@/data/contact";

vi.mock("motion/react", () => import("@/test/motionMock"));
vi.mock("next/navigation", () => ({
  usePathname: () => "/website-design-middle-georgia",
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
import WebsiteDesignMiddleGeorgiaClient from "../WebsiteDesignMiddleGeorgiaClient";
import {
  websiteDesignMgFaqText,
  websiteDesignMgFaqs,
} from "@/data/websiteDesignMiddleGeorgia";

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("/website-design-middle-georgia page", () => {
  it("labels every contact-form CTA Send me a message", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    expect(screen.queryByText(/Use the contact form|Contact me/)).toBeNull();
    const formLinks = container.querySelectorAll('a[href="/contact"]');
    expect(formLinks.length).toBe(2);
    formLinks.forEach((a) => expect(a).toHaveTextContent("Send me a message"));
  });

  it("tracks every Send me a message click as message_click from local_landing", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    const formLinks = container.querySelectorAll('a[href="/contact"]');
    formLinks.forEach((a) => fireEvent.click(a));
    expect(trackMessageClick).toHaveBeenCalledTimes(formLinks.length);
    for (const call of vi.mocked(trackMessageClick).mock.calls) {
      expect(call).toEqual(["local_landing"]);
    }
  });

  it("tracks Calendly, phone, and email clicks as local_landing", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    const groups = [
      [CONSULT_CALL_URL, trackBookCallClick],
      [PHONE_HREF, trackPhoneClick],
      [EMAIL_HREF, trackEmailClick],
    ] as const;
    for (const [href, fn] of groups) {
      const links = container.querySelectorAll(`a[href="${href}"]`);
      expect(links.length).toBeGreaterThan(0);
      links.forEach((a) => fireEvent.click(a));
      expect(fn).toHaveBeenCalledTimes(links.length);
      for (const call of vi.mocked(fn).mock.calls) {
        expect(call).toEqual(["local_landing"]);
      }
    }
  });

  it("makes no sold-data claims about Dexter's site", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    expect(container.textContent).not.toMatch(/\bsold\b|recent sales/i);
    expect(container.textContent).not.toMatch(/real-?time/i);
  });

  it("points the cost FAQ at the Georgia cost guide", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    const link = container.querySelector(
      'details a[href="/website-cost-georgia"]',
    );
    expect(link).not.toBeNull();
    expect(link?.closest("details")?.querySelector("summary")).toHaveTextContent(
      /How much does a website cost/,
    );
  });

  it("keeps each FAQ's visible answer equal to its structured-data text", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    const details = container.querySelectorAll("details");
    expect(details).toHaveLength(websiteDesignMgFaqs.length);
    websiteDesignMgFaqs.forEach((faq, i) => {
      expect(details[i].querySelector("p")?.textContent).toBe(
        websiteDesignMgFaqText(faq),
      );
    });
  });

  describe("Macon section", () => {
    function maconSection(container: HTMLElement) {
      const section = container.querySelector("section#macon");
      expect(section).not.toBeNull();
      return section as HTMLElement;
    }

    it("sits right after the towns section and before How a project works", () => {
      const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
      const h2s = [...container.querySelectorAll("h2")].map((h) => h.textContent);
      const towns = h2s.indexOf("Towns I work with in Middle Georgia");
      expect(h2s[towns + 1]).toBe("Website design in Macon and Bibb County");
      expect(h2s[towns + 2]).toBe("How a project works");
      expect(maconSection(container).querySelector("h2")).toHaveTextContent(
        "Website design in Macon and Bibb County",
      );
    });

    it("clears the fixed header when jumped to", () => {
      const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
      expect(maconSection(container).className).toMatch(/scroll-mt-/);
    });

    it("is linked from the Macon town card only", () => {
      const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
      const links = container.querySelectorAll('a[href="#macon"]');
      expect(links).toHaveLength(1);
      expect(links[0].closest("div")?.querySelector("h3")).toHaveTextContent(
        /^Macon$/,
      );
    });

    it("links to the cost guide and Middle Georgia project pages", () => {
      const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
      const section = maconSection(container);
      for (const href of [
        "/website-cost-georgia",
        "/projects/lexisFreshSlateCleanings",
        "/projects/dexter-gordy-realtor",
        "/projects/lisa-dunn-real-estate",
        "/projects/level-up-media-outlet",
      ]) {
        expect(section.querySelector(`a[href="${href}"]`), href).not.toBeNull();
      }
    });

    it("says where I am, names trades as who I build for, and claims no Macon client or price", () => {
      const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
      const text = maconSection(container).textContent ?? "";
      expect(text).toContain("I'm based in Byron, just down the road.");
      expect(text).toContain("contractors, handymen, and other trades");
      expect(text).toMatch(/Middle Georgia projects/);
      expect(text).not.toMatch(/Macon (client|project)s?\b|clients? in Macon|built (sites|websites) for contractors/i);
      expect(text).not.toMatch(/\$\d/);
      expect(text).not.toMatch(/real-?time|dual-?MLS/i);
    });
  });

  it("never nests a button inside a link", () => {
    const { container } = render(<WebsiteDesignMiddleGeorgiaClient />);
    expect(container.querySelector("a button")).toBeNull();
  });
});
