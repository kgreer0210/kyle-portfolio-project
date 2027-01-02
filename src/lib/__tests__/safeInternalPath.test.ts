import { afterEach, describe, expect, it, vi } from "vitest";
import { isSafeInternalPath } from "@/lib/crm";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isSafeInternalPath", () => {
  it.each([
    "/",
    "/portal",
    "/admin/tickets/new?share=abc123",
    "/reset-password?recovery=1",
    "/portal/tickets#latest",
    "/portal/tickets?view=all&q=printer%20jam#top",
    "/portal/tickets?q=a%5Cb%0A&from=//example.com#//example.com",
    "/portal/tickets?q=a/../b",
    "/portal/../admin?tab=bank-documents",
    "/portal/tickets?q=café",
  ])("accepts the same-site path %j", (path) => {
    expect(isSafeInternalPath(path)).toBe(true);
  });

  it.each([
    null,
    undefined,
    "",
    "portal",
    "https://evil.com",
    "https://www.kygrsolutions.com/portal",
    "javascript:alert(1)",
    "//evil.com",
    "///evil.com",
    " /portal",
  ])("refuses %j", (value) => {
    expect(isSafeInternalPath(value)).toBe(false);
  });

  it("refuses a repeated query parameter", () => {
    const repeated = ["/portal", "/admin"] as unknown as string;
    expect(isSafeInternalPath(repeated)).toBe(false);
  });

  it.each([
    "/.//evil.com",
    "/a/..//evil.com",
    "/..//evil.com",
    "/portal/./..//evil.com/path?x=1#y",
    "/%2e//evil.com",
    "/a/%2E%2E//evil.com",
    "/a/.%2e//evil.com",
  ])("refuses %j, which normalizes to a protocol-relative URL", (value) => {
    expect(isSafeInternalPath(value)).toBe(false);
  });

  it.each([
    "/\\evil.com",
    "/.\\/evil.com",
    "/a\\..\\\\evil.com",
    "/portal\\tickets",
    "/portal?q=\\",
  ])("refuses the backslash in %j", (value) => {
    expect(isSafeInternalPath(value)).toBe(false);
  });

  it.each([
    "/\t/evil.com",
    "/\n/evil.com",
    "/\r/evil.com",
    "/.\t.//evil.com",
    "/portal\u0000",
    "/portal?q=\u001f",
    "/portal#\u007f",
    "/portal\u0085",
  ])("refuses the control character in %j", (value) => {
    expect(isSafeInternalPath(value)).toBe(false);
  });

  it.each(["http://127.0.0.1:4000", "not a url", "file:///tmp"])(
    "gives the same answers when NEXT_PUBLIC_SITE_URL is %j",
    (siteUrl) => {
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", siteUrl);
      expect(isSafeInternalPath("/portal?view=all#top")).toBe(true);
      expect(isSafeInternalPath("/.//evil.com")).toBe(false);
    },
  );
});
