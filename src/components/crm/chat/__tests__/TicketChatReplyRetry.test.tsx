// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import TicketChat from "../TicketChat";

const fetchMock = vi.fn();

beforeEach(() => {
  router.refresh.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  render(
    <TicketChat
      ticketId="t-1"
      organizationId="org-1"
      heading={<h2>#12</h2>}
      items={[
        {
          id: "m-1",
          kind: "kyle_message",
          channel: "portal",
          body: "On it",
          attachments: [],
          delivery: { state: "not_delivered", detail: "The email couldn't be sent", retryable: true, retryReply: true },
          at: "2027-01-02T15:00:00.000Z",
          timeLabel: "10:00 AM",
          dayKey: "2027-01-02",
          dayLabel: "Today",
        },
      ]}
      destination={{ label: "Reply to client", sendLabel: "Email client", notice: null }}
      details={null}
    />,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TicketChat Try again on an undelivered reply", () => {
  it("retries once through the Ticket's route and refreshes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    expect(screen.getByText(/Not delivered · The email couldn't be sent/)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/admin/tickets/t-1/retry-delivery");
    expect(JSON.parse(init.body)).toEqual({ messageId: "m-1" });
  });

  it("shows why it failed again and refreshes the reply's state", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Still not delivered." }), { status: 422 }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Still not delivered.");
    expect(router.refresh).toHaveBeenCalled();
  });
});
