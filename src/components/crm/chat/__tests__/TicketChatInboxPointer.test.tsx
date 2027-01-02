// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import TicketChat, { type TicketReplyDestination } from "../TicketChat";

const logged: TicketReplyDestination = { label: "Reply", sendLabel: "Save reply", notice: "Logged ticket notice." };

function show(destination: TicketReplyDestination) {
  render(<TicketChat ticketId="t-1" organizationId="org-1" heading={<h2>#12</h2>} items={[]} destination={destination} details={null} />);
}

afterEach(cleanup);

describe("TicketChat pointer to the Inbox", () => {
  it("links to the client's Inbox conversation beside the Logged ticket notice", () => {
    show({ ...logged, inboxHref: "/admin/inbox/org-1" });
    expect(screen.getByText(/Logged ticket notice\./)).toHaveTextContent("To answer the client's texts here, use their Inbox conversation.");
    expect(screen.getByRole("link", { name: "Inbox conversation" })).toHaveAttribute("href", "/admin/inbox/org-1");
    expect(screen.getByRole("button", { name: "Save reply" })).toBeInTheDocument();
  });

  it("shows no link without one", () => {
    show(logged);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
