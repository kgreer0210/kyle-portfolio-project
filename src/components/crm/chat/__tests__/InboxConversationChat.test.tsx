// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import InboxConversationChat from "../InboxConversationChat";
import type { ChatTimelineItem } from "../types";

const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const GROUP = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";

const items: ChatTimelineItem[] = [
  {
    id: "cm-1",
    kind: "client_message",
    channel: "text",
    body: "thanks!",
    attachments: [],
    pending: true,
    at: "2026-12-04T15:00:00.000Z",
    timeLabel: "10:00 AM",
    dayKey: "2026-12-04",
    dayLabel: "Today",
  },
];

const fetchMock = vi.fn();

beforeEach(() => {
  router.refresh.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderChat(overrides: Partial<React.ComponentProps<typeof InboxConversationChat>> = {}) {
  return render(
    <InboxConversationChat
      organizationId={ORG}
      organizationName="Acme"
      items={items}
      pendingGroupId={GROUP}
      pendingCount={1}
      sendLabel="Text (478) …-0101"
      disabledReason={null}
      {...overrides}
    />,
  );
}

describe("InboxConversationChat", () => {
  it("shows the pending action bar with No reply needed, which archives the group and refreshes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderChat();

    expect(screen.getByText("1 pending text")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "No reply needed" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/admin/inbox/${ORG}/dismiss`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ pendingGroupId: GROUP }) }),
    );
  });

  const undelivered: ChatTimelineItem = {
    id: "cm-9",
    kind: "kyle_message",
    channel: "text",
    body: "Your site is back up.",
    attachments: [],
    delivery: { state: "not_delivered", detail: "Unreachable phone", retryable: true },
    at: "2026-12-04T15:05:00.000Z",
    timeLabel: "10:05 AM",
    dayKey: "2026-12-04",
    dayLabel: "Today",
  };

  it("tries an undelivered text again and refreshes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderChat({ items: [...items, undelivered], pendingGroupId: null, pendingCount: 0 });

    expect(screen.getByText(/Not delivered/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/admin/inbox/${ORG}/retry`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ conversationMessageId: "cm-9" }) }),
    );
  });

  it("says why when Try again can't send", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "Not sent: this number texted STOP." }), { status: 422 }),
    );
    renderChat({ items: [...items, undelivered], pendingGroupId: null, pendingCount: 0 });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent: this number texted STOP.");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("has no action bar when nothing is pending", () => {
    renderChat({ pendingGroupId: null, pendingCount: 0 });

    expect(screen.queryByRole("button", { name: "No reply needed" })).not.toBeInTheDocument();
  });

  it("sends a reply to the named number and refreshes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderChat();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "You're welcome" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-0101" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/inbox/${ORG}/reply`);
    expect(JSON.parse(init.body)).toEqual({ body: "You're welcome", requestId: expect.any(String) });
  });

  it("shows Not sent with the reason, keeping the draft", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "Not sent: this number texted STOP.", reason: "opted_out" }), {
        status: 422,
      }),
    );
    renderChat();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "You're welcome" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-0101" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent: this number texted STOP.");
    expect(screen.getByRole("textbox")).toHaveValue("You're welcome");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("says why there's nobody to text", () => {
    renderChat({ sendLabel: "Text client", disabledReason: "Nobody to text: no saved number has texted me." });

    expect(screen.getByText("Nobody to text: no saved number has texted me.")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeDisabled();
  });
});
