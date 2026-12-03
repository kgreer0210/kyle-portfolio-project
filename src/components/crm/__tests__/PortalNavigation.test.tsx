// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/portal/tickets",
}));

import PortalNavigation from "../PortalNavigation";

afterEach(() => {
  cleanup();
});

describe("PortalNavigation", () => {
  it("shows only Home, Support and Settings", () => {
    render(<PortalNavigation />);
    const nav = screen.getByRole("navigation", { name: "Client navigation" });
    const labels = Array.from(nav.querySelectorAll("a")).map((link) => link.textContent);
    expect(labels).toEqual(["Home", "Support", "Settings"]);
  });

  it("marks the current section", () => {
    render(<PortalNavigation />);
    expect(screen.getByRole("link", { name: "Support" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Home" }).getAttribute("aria-current")).toBeNull();
  });
});
