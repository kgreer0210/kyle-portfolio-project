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

const TICKET = "9a8b7c6d-1111-4222-8333-444455556666";
const tickets = [
  { id: TICKET, number: 12, title: "Contact form", statusLabel: "Done" },
  { id: "9a8b7c6d-1111-4222-8333-444455557777", number: 9, title: "Logo swap", statusLabel: "Open" },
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
      group={{ id: GROUP, textCount: 1, pendingCount: 1, pending: true, defaultTitle: "thanks!" }}
      tickets={tickets}
      sendLabel="Text (478) …-0101"
      replyNumber="+14785550101"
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
    renderChat({ items: [...items, undelivered], group: null });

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
    renderChat({ items: [...items, undelivered], group: null });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent: this number texted STOP.");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("has no action bar when nothing is pending", () => {
    renderChat({ group: null });

    expect(screen.queryByRole("button", { name: "No reply needed" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Convert to Ticket" })).not.toBeInTheDocument();
  });

  it("sends a reply to the named number and refreshes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderChat();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "You're welcome" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-0101" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/inbox/${ORG}/reply`);
    expect(JSON.parse(init.body)).toEqual({
      body: "You're welcome",
      requestId: expect.any(String),
      expectedTo: "+14785550101",
    });
  });

  it("refreshes to show the new number when another one texted, keeping the draft and its request ID", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ error: "Not sent: a new text arrived from another number.", reason: "number_changed" }),
        { status: 409 },
      ),
    );
    renderChat();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "You're welcome" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-0101" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("a new text arrived");
    expect(screen.getByRole("textbox")).toHaveValue("You're welcome");
    expect(router.refresh).toHaveBeenCalled();
  });

  describe("a reply's request ID", () => {
    const sentIds = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).requestId as string);

    async function sendDraft(value: string) {
      fireEvent.change(screen.getByRole("textbox"), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Text (478) …-0101" }));
      // The box is read-only while the send is out.
      await waitFor(() => expect(screen.getByRole("textbox")).not.toHaveAttribute("readonly"));
    }

    it("says a lost connection's outcome is unknown, and an unchanged resend reuses the ID so it can't go out twice", async () => {
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      renderChat();

      await sendDraft("You're welcome");
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(/can't tell whether/i);
      expect(alert).toHaveTextContent(/won't send it twice/i);
      expect(alert).not.toHaveTextContent(/^Not sent/);

      await sendDraft("You're welcome");
      const [first, second] = sentIds();
      expect(second).toBe(first);
    });

    it("starts a new ID when the draft is edited after a failed attempt", async () => {
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      renderChat();

      await sendDraft("You're welcome");
      await sendDraft("You're welcome!");

      const [first, second] = sentIds();
      expect(second).not.toBe(first);
    });

    it("starts a new ID after the server held it back as a conflict or unknown", async () => {
      for (const reason of ["conflict", "unknown"]) {
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "Held.", reason }), { status: 409 }),
        );
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        renderChat();

        await sendDraft("You're welcome");
        await sendDraft("You're welcome");

        const [first, second] = sentIds();
        expect(second).not.toBe(first);
        cleanup();
      }
    });

    it("keeps the ID while an earlier send is still in flight", async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Still sending.", reason: "in_flight" }), { status: 409 }),
      );
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      renderChat();

      await sendDraft("You're welcome");
      await sendDraft("You're welcome");

      const [first, second] = sentIds();
      expect(second).toBe(first);
    });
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

  it("converts the pending texts with an editable title, then links to the new Ticket", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ticketId: TICKET, ticketNumber: 13 }), { status: 201 }));
    renderChat({ group: { id: GROUP, textCount: 2, pendingCount: 2, pending: true, defaultTitle: "the form is broken" } });

    expect(screen.getByText("2 pending texts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Convert to Ticket" }));
    const dialog = screen.getByRole("dialog", { name: "Convert to Ticket" });
    const title = screen.getByLabelText("Ticket title");
    expect(title).toHaveValue("the form is broken");
    fireEvent.change(title, { target: { value: "Contact form not sending" } });
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));

    const link = await screen.findByRole("link", { name: "Open #13" });
    expect(link).toHaveAttribute("href", `/admin/tickets/${TICKET}`);
    expect(dialog).not.toBeInTheDocument();
    expect(router.refresh).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/inbox/${ORG}/convert`);
    expect(JSON.parse(init.body)).toEqual({ pendingGroupId: GROUP, title: "Contact form not sending" });
  });

  it("converts once on a double tap", async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => (answer = resolve)));
    renderChat();

    fireEvent.click(screen.getByRole("button", { name: "Convert to Ticket" }));
    const convert = screen.getByRole("button", { name: "Convert" });
    fireEvent.click(convert);
    fireEvent.click(convert);
    answer(new Response(JSON.stringify({ ticketId: TICKET, ticketNumber: 13 }), { status: 201 }));

    await screen.findByRole("link", { name: "Open #13" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("adds the texts to one of the client's Tickets, picked from that client's list only", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ticketId: TICKET, reopened: true }), { status: 200 }));
    renderChat();

    fireEvent.click(screen.getByRole("button", { name: "Add to Ticket" }));
    const picker = screen.getByLabelText("Ticket");
    expect([...(picker as HTMLSelectElement).options].map((option) => option.textContent)).toEqual([
      "Choose a Ticket",
      "#12 Contact form (Done)",
      "#9 Logo swap (Open)",
    ]);
    fireEvent.change(picker, { target: { value: TICKET } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByRole("link", { name: "Open #12" })).toHaveAttribute("href", `/admin/tickets/${TICKET}`);
    expect(screen.getByText(/reopened/i)).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/inbox/${ORG}/attach`);
    expect(JSON.parse(init.body)).toEqual({ pendingGroupId: GROUP, ticketId: TICKET });
  });

  it("says when the client has no Ticket to add to", () => {
    renderChat({ tickets: [] });

    fireEvent.click(screen.getByRole("button", { name: "Add to Ticket" }));

    expect(screen.getByText("This client has no Tickets yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
  });

  it("still offers Convert and Add for answered or archived texts, without No reply needed", () => {
    renderChat({ group: { id: GROUP, textCount: 2, pendingCount: 0, pending: false, defaultTitle: "thanks!" } });

    expect(screen.getByText("2 texts in no Ticket")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Convert to Ticket" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to Ticket" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "No reply needed" })).not.toBeInTheDocument();
  });

  it("converts an earlier group still in no Ticket, once on a double tap", async () => {
    const EARLIER = "1e2d3c4b-5a69-4788-9a0b-c1d2e3f40516";
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => (answer = resolve)));
    renderChat({
      group: null,
      earlierGroups: [{ id: EARLIER, textCount: 2, pendingCount: 0, pending: false, defaultTitle: "old question about hosting" }],
    });

    expect(screen.getByText("Earlier texts in no Ticket (1)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Convert to Ticket: old question about hosting" }));
    expect(screen.getByLabelText("Ticket title")).toHaveValue("old question about hosting");
    const convert = screen.getByRole("button", { name: "Convert" });
    fireEvent.click(convert);
    fireEvent.click(convert);
    answer(new Response(JSON.stringify({ ticketId: TICKET, ticketNumber: 14 }), { status: 201 }));

    await screen.findByRole("link", { name: "Open #14" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/inbox/${ORG}/convert`);
    expect(JSON.parse(init.body)).toEqual({ pendingGroupId: EARLIER, title: "old question about hosting" });
  });

  it("adds an earlier group to a Ticket, apart from the latest group", async () => {
    const EARLIER = "1e2d3c4b-5a69-4788-9a0b-c1d2e3f40516";
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ticketId: TICKET, reopened: false }), { status: 200 }));
    renderChat({
      earlierGroups: [{ id: EARLIER, textCount: 1, pendingCount: 0, pending: false, defaultTitle: "old question about hosting" }],
    });

    fireEvent.click(screen.getByRole("button", { name: "Add to Ticket: old question about hosting" }));
    fireEvent.change(screen.getByLabelText("Ticket"), { target: { value: TICKET } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await screen.findByRole("link", { name: "Open #12" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ pendingGroupId: EARLIER, ticketId: TICKET });
  });

  it("shows why a convert failed and keeps the dialog open", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Those texts no longer exist." }), { status: 404 }));
    renderChat();

    fireEvent.click(screen.getByRole("button", { name: "Convert to Ticket" }));
    fireEvent.click(screen.getByRole("button", { name: "Convert" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Those texts no longer exist.");
    expect(screen.getByRole("dialog", { name: "Convert to Ticket" })).toBeInTheDocument();
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
