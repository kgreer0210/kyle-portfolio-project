import { describe, expect, it, vi } from "vitest";
import robots from "../robots";
import sitemap from "../sitemap";
import { metadata as rootMetadata } from "../layout";
import { metadata as homeMetadata } from "../page";
import { metadata as aboutMetadata } from "../about/page";
import { metadata as servicesMetadata } from "../services/page";
import { metadata as projectsMetadata } from "../projects/page";
import { metadata as contactMetadata } from "../contact/page";
import { metadata as idxMetadata } from "../idx/page";
import { metadata as middleGeorgiaMetadata } from "../website-design-middle-georgia/page";
import { metadata as costGuideMetadata } from "../website-cost-georgia/page";
import { metadata as loginMetadata } from "../login/page";
import { metadata as resetPasswordMetadata } from "../reset-password/page";
import { generateMetadata as projectMetadata } from "../projects/[projectId]/page";
import { projects, isComingSoonProject } from "@/data/projects";
import { CANONICAL_SITE_URL } from "@/lib/siteUrl";

// The root layout pulls in global CSS, Google fonts, and the client shell,
// none of which matter for its exported metadata.
vi.mock("../globals.css", () => ({}));
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "" }),
  Geist_Mono: () => ({ variable: "" }),
}));
vi.mock("@/components/AppShell", () => ({ default: () => null }));
// Page modules import their client components; metadata is all these tests read.
vi.mock("@/components/crm/LoginForm", () => ({ default: () => null }));
vi.mock("@/components/crm/PasskeyLogin", () => ({ default: () => null }));
vi.mock("@/components/crm/InviteAcceptance", () => ({ default: () => null }));
vi.mock("@/components/crm/ResetPasswordForm", () => ({ default: () => null }));

describe("canonical host", () => {
  it("is the www origin", () => {
    expect(CANONICAL_SITE_URL).toBe("https://www.kygrsolutions.com");
  });

  it("uses www for every sitemap URL", () => {
    const urls = sitemap().map((entry) => entry.url);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url.startsWith("https://www.kygrsolutions.com")).toBe(true);
    }
    expect(urls).toContain("https://www.kygrsolutions.com");
    expect(urls).toContain("https://www.kygrsolutions.com/about");
    expect(urls).toContain("https://www.kygrsolutions.com/privacy");
    expect(urls).toContain("https://www.kygrsolutions.com/terms");
    expect(urls).toContain("https://www.kygrsolutions.com/sms");
  });

  it("points robots at the www sitemap", () => {
    expect(robots().sitemap).toBe("https://www.kygrsolutions.com/sitemap.xml");
  });

  it("sets metadataBase and openGraph.url to www", () => {
    expect(String(rootMetadata.metadataBase)).toBe(
      "https://www.kygrsolutions.com/",
    );
    expect(rootMetadata.openGraph?.url).toBe("https://www.kygrsolutions.com");
  });

  it("does not set a canonical on the root layout (it would leak to private pages)", () => {
    expect(rootMetadata.alternates).toBeUndefined();
  });
});

describe("self-referencing canonicals", () => {
  it.each([
    ["/", homeMetadata],
    ["/about", aboutMetadata],
    ["/services", servicesMetadata],
    ["/projects", projectsMetadata],
    ["/contact", contactMetadata],
    ["/idx", idxMetadata],
    ["/website-design-middle-georgia", middleGeorgiaMetadata],
    ["/website-cost-georgia", costGuideMetadata],
  ])("%s declares its own canonical", (path, metadata) => {
    expect(metadata.alternates?.canonical).toBe(path);
  });

  it("project detail pages declare their own canonical", async () => {
    const project = projects.find((p) => !isComingSoonProject(p));
    expect(project).toBeDefined();
    const metadata = await projectMetadata({
      params: Promise.resolve({ projectId: project!.id }),
    });
    expect(metadata.alternates?.canonical).toBe(`/projects/${project!.id}`);
  });

  it("unknown project ids get no canonical", async () => {
    const metadata = await projectMetadata({
      params: Promise.resolve({ projectId: "does-not-exist" }),
    });
    expect(metadata.alternates).toBeUndefined();
  });
});

describe("/website-cost-georgia metadata", () => {
  const cost = costGuideMetadata;

  it("is in the sitemap at its www URL", () => {
    const urls = sitemap().map((entry) => entry.url);
    expect(urls).toContain("https://www.kygrsolutions.com/website-cost-georgia");
  });

  it("uses the brief's title and description", () => {
    expect(cost.title).toBe("How Much Does a Website Cost in Georgia?");
    expect(cost.description).toBe(
      "What a small business website costs in Georgia, including Macon and Warner Robins. Honest ranges, what changes the price, and when custom is worth it.",
    );
  });

  it("has its own Open Graph and Twitter tags, not the homepage's", () => {
    const og = cost.openGraph as Record<string, unknown>;
    const twitter = cost.twitter as Record<string, unknown>;
    expect(og.url).toBe("/website-cost-georgia");
    expect(og.title).toBe(cost.title);
    expect(og.description).toBe(cost.description);
    expect(twitter.title).toBe(cost.title);
    expect(twitter.description).toBe(cost.description);
    expect(og.title).not.toBe(rootMetadata.openGraph?.title);
    expect(twitter.description).not.toBe(rootMetadata.twitter?.description);
    // A page-level openGraph or twitter object replaces the layout's whole
    // object, so the share image has to be restated here.
    expect(og.images).toBeTruthy();
    expect(twitter.images).toBeTruthy();
  });

  it("stays indexable", () => {
    expect(cost.robots).toBeUndefined();
    expect(rootMetadata.robots).toMatchObject({ index: true, follow: true });
  });
});

describe("auth pages", () => {
  it.each([
    ["/login", loginMetadata],
    ["/reset-password", resetPasswordMetadata],
  ])("%s is noindex but followed", (_path, metadata) => {
    expect(metadata.robots).toEqual({ index: false, follow: true });
  });

  it.each(["/login", "/reset-password"])(
    "%s is left out of the sitemap",
    (path) => {
      const urls = sitemap().map((entry) => entry.url);
      expect(urls).not.toContain(`https://www.kygrsolutions.com${path}`);
    },
  );

  it.each(["/login", "/reset-password"])(
    "%s is not blocked in robots.txt, so crawlers can see the noindex",
    (path) => {
      const rules = [robots().rules].flat();
      for (const rule of rules) {
        const disallow = [rule.disallow ?? []].flat();
        for (const prefix of disallow) {
          expect(path.startsWith(prefix)).toBe(false);
        }
      }
    },
  );
});
