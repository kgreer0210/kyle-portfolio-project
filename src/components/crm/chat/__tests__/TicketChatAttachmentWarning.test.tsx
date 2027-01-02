// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import TicketChat, { type TicketReplyDestination } from "../TicketChat";

const warning = "Texts don't include or mention attachments.";
const destination: TicketReplyDestination = { label: "Text client", sendLabel: "Text (478) …-1234", notice: null };

function show(to: TicketReplyDestination) {
  render(<TicketChat ticketId="t-1" organizationId="org-1" heading={<h2>#12</h2>} items={[]} destination={to} details={null} />);
}
const attach = (files: File[] = [new File(["data"], "quote.pdf", { type: "application/pdf" })]) =>
  fireEvent.change(screen.getByLabelText("Attach files"), { target: { files } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TicketChat attachment warning", () => {
  it("shows once files are attached to a public reply, and clears after sending", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    show({ ...destination, attachmentWarning: warning });
    expect(screen.queryByText(warning)).toBeNull();

    attach();
    expect(screen.getByRole("status")).toHaveTextContent(warning);

    fireEvent.click(screen.getByRole("radio", { name: "Internal note" }));
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Text client" }));
    expect(screen.getByText(warning)).toBeInTheDocument();

    attach([]);
    expect(screen.queryByText(warning)).toBeNull();

    attach();
    fireEvent.change(screen.getByRole("textbox", { name: "Text client" }), { target: { value: "See attached" } });
    fireEvent.click(screen.getByRole("button", { name: destination.sendLabel }));
    await waitFor(() => expect(screen.queryByText("quote.pdf")).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(warning)).toBeNull();
  });

  it("shows nothing when the recipient can open the files", () => {
    show(destination);
    attach();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
