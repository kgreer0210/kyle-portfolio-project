// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/inbox/org-1",
}));

import AdminNavigation from "../AdminNavigation";

afterEach(() => {
  cleanup();
});

describe("AdminNavigation", () => {
  it("puts the Inbox first", () => {
    render(<AdminNavigation />);
    const nav = screen.getByRole("navigation", { name: "Admin navigation" });
    const hrefs = Array.from(nav.querySelectorAll("a")).map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual(["/admin/inbox", "/admin", "/admin/tickets", "/admin/clients", "/admin/settings/security"]);
  });

  it("shows how many Pending texts wait, and marks the Inbox current inside a conversation", () => {
    render(<AdminNavigation pendingTextCount={3} />);
    const inbox = screen.getByRole("link", { name: /Inbox/ });
    expect(inbox.textContent).toContain("3");
    expect(inbox.getAttribute("aria-label")).toBe("Inbox, 3 pending");
    expect(inbox.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBeNull();
  });

  it("shows no count when nothing is pending", () => {
    render(<AdminNavigation pendingTextCount={0} />);
    expect(screen.getByRole("link", { name: "Inbox" }).textContent).toBe("Inbox");
  });
});
