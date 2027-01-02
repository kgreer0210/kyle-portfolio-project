// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import TicketChat from "../TicketChat";
import type { ChatTimelineItem } from "../types";

const TICKET = "9a8b7c6d-1111-4222-8333-444455556666";
const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";

const items: ChatTimelineItem[] = [
  {
    id: `${TICKET}:opened`,
    kind: "client_message",
    channel: "text",
    body: "the footer link is wrong",
    attachments: [],
    at: "2026-12-04T15:00:00.000Z",
    timeLabel: "10:00 AM",
    dayKey: "2026-12-04",
    dayLabel: "Today",
  },
  {
    id: "msg-reply",
    kind: "kyle_message",
    channel: "text",
    body: "On it",
    attachments: [],
    delivery: { state: "not_delivered", detail: "Unreachable phone", retryable: true, retryId: "cm-reply" },
    at: "2026-12-04T15:01:00.000Z",
    timeLabel: "10:01 AM",
    dayKey: "2026-12-04",
    dayLabel: "Today",
  },
];

const textDestination = { label: "Text client", sendLabel: "Text (478) …-1234", notice: null };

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

function renderChat(overrides: Partial<React.ComponentProps<typeof TicketChat>> = {}) {
  return render(
    <TicketChat
      ticketId={TICKET}
      organizationId={ORG}
      heading={<h2>#12 Footer link</h2>}
      items={items}
      destination={textDestination}
      details={<p>Status form here</p>}
      {...overrides}
    />,
  );
}

function ok(body: unknown = { ok: true }) {
  return new Response(JSON.stringify(body), { status: 201, headers: { "content-type": "application/json" } });
}

function sentForm(): FormData {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  expect(url).toBe(`/api/crm/tickets/${TICKET}/messages`);
  expect(init.method).toBe("POST");
  return init.body as FormData;
}

describe("TicketChat reply box", () => {
  it("names where a reply goes: the client's number on a Text ticket, Save note for a note", () => {
    renderChat();

    expect(screen.getByRole("radio", { name: "Text client" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Text (478) …-1234" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Internal note" }));
    expect(screen.getByRole("button", { name: "Save note" })).toBeInTheDocument();
  });

  it("says Email client on Portal and Email tickets", () => {
    renderChat({ destination: { label: "Reply to client", sendLabel: "Email client", notice: null } });

    expect(screen.getByRole("radio", { name: "Reply to client" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Email client" })).toBeInTheDocument();
  });

  it("keeps the Logged-ticket notice and says a reply is saved, not sent", () => {
    renderChat({
      destination: {
        label: "Reply",
        sendLabel: "Save reply",
        notice: "Logged ticket: the client never gets a message about it.",
      },
    });

    expect(screen.getByText("Logged ticket: the client never gets a message about it.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save reply" })).toBeInTheDocument();
  });

  it("saves a note as internal, then resets to Text client and refreshes", async () => {
    fetchMock.mockResolvedValueOnce(ok());
    renderChat();

    fireEvent.click(screen.getByRole("radio", { name: "Internal note" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Internal note" }), { target: { value: "check DNS" } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const form = sentForm();
    expect(form.get("visibility")).toBe("internal");
    expect(form.get("body")).toBe("check DNS");
    expect(screen.getByRole("radio", { name: "Text client" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Text (478) …-1234" })).toBeInTheDocument();
  });

  it("sends a public reply with its attachments and clears them", async () => {
    fetchMock.mockResolvedValueOnce(ok());
    renderChat();

    const file = new File(["png"], "logo.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Attach files"), { target: { files: [file] } });
    expect(screen.getByText("logo.png")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Text client" }), { target: { value: "Fixed it" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const form = sentForm();
    expect(form.get("visibility")).toBe("public");
    expect(form.get("body")).toBe("Fixed it");
    expect((form.getAll("attachments")[0] as File).name).toBe("logo.png");
    expect(screen.queryByText("logo.png")).not.toBeInTheDocument();
  });

  it("refuses too many files before sending", async () => {
    renderChat();

    const files = Array.from({ length: 6 }, (_, i) => new File(["x"], `f${i}.png`, { type: "image/png" }));
    fireEvent.change(screen.getByLabelText("Attach files"), { target: { files } });
    fireEvent.change(screen.getByRole("textbox", { name: "Text client" }), { target: { value: "here" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/up to 5 files/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says when the reply went but its attachments didn't", async () => {
    fetchMock.mockResolvedValueOnce(ok({ ok: true, attachmentError: "Your reply was sent, but the attachments didn't upload." }));
    renderChat();

    fireEvent.change(screen.getByRole("textbox", { name: "Text client" }), { target: { value: "Fixed it" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));

    expect(await screen.findByRole("status")).toHaveTextContent("the attachments didn't upload");
    expect(screen.getByRole("textbox", { name: "Text client" })).toHaveValue("");
  });

  it("keeps the draft and shows why when it can't send", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Unable to send reply." }), { status: 500 }),
    );
    renderChat();

    fireEvent.change(screen.getByRole("textbox", { name: "Text client" }), { target: { value: "Fixed it" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to send reply.");
    expect(screen.getByRole("textbox", { name: "Text client" })).toHaveValue("Fixed it");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("drafts a reply with AI into the box, with my instructions", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Hi Jane, it's fixed.", { status: 200 }));
    renderChat();

    fireEvent.click(screen.getByText("Draft with AI"));
    fireEvent.change(screen.getByLabelText("Instructions for the draft"), { target: { value: "say it's fixed" } });
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Text client" })).toHaveValue("Hi Jane, it's fixed."),
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/tickets/${TICKET}/draft-reply`);
    expect(JSON.parse(init.body as string)).toEqual({ instructions: "say it's fixed" });
  });

  it("reports an empty AI draft and keeps my message and instructions", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fetchMock.mockResolvedValueOnce(new Response("  ", { status: 200 }));
    renderChat();
    const box = screen.getByRole("textbox", { name: "Text client" });
    fireEvent.change(box, { target: { value: "My own words" } });

    fireEvent.click(screen.getByText("Draft with AI"));
    fireEvent.change(screen.getByLabelText("Instructions for the draft"), { target: { value: "say it's fixed" } });
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't draft a reply");
    expect(box).toHaveValue("My own words");
    expect(screen.getByLabelText("Instructions for the draft")).toHaveValue("say it's fixed");
    vi.restoreAllMocks();
  });

  it("warns when an AI draft is cut off", async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new TypeError("network error"));
        else controller.enqueue(new TextEncoder().encode("Hi Jane,"));
        sent = true;
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
    renderChat();

    fireEvent.click(screen.getByText("Draft with AI"));
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("cut off");
    expect(screen.getByRole("textbox", { name: "Text client" })).toHaveValue("Hi Jane,");
  });
});

describe("TicketChat delivery", () => {
  it("shows a text reply's delivery status and tries it again by its conversation text", async () => {
    fetchMock.mockResolvedValueOnce(ok());
    renderChat();

    const reply = screen.getByText("On it").closest("[data-chat-item]") as HTMLElement;
    expect(within(reply).getByText(/Not delivered/)).toBeInTheDocument();
    fireEvent.click(within(reply).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/admin/inbox/${ORG}/retry`);
    expect(JSON.parse(init.body as string)).toEqual({ conversationMessageId: "cm-reply" });
  });
});

describe("TicketChat Details", () => {
  it("opens the Details sheet from the header and closes it", () => {
    renderChat();

    const sheet = screen.getByTestId("ticket-details");
    expect(sheet.className).toMatch(/(^|\s)hidden(\s|$)/);
    expect(sheet.className).toMatch(/xl:block/);

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "Ticket details" });
    expect(dialog).toBe(sheet);
    expect(within(dialog).getByText("Status form here")).toBeInTheDocument();
    expect(sheet.className).not.toMatch(/(^|\s)hidden(\s|$)/);

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(sheet.className).toMatch(/(^|\s)hidden(\s|$)/);
  });

  it("closes the sheet with Escape", () => {
    renderChat();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps Tab focus inside the open sheet", () => {
    renderChat({ details: <a href="/x">Edit cost</a> });

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", { name: "Ticket details" });
    const close = within(dialog).getByRole("button", { name: "Close" });
    const last = within(dialog).getByRole("link", { name: "Edit cost" });
    expect(close).toHaveFocus();

    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(close).toHaveFocus();

    // Focus that escaped (e.g. a click behind the sheet) comes back on Tab.
    screen.getByPlaceholderText("Write a reply").focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(close).toHaveFocus();
  });

  it("closes the sheet when the screen widens past the xl breakpoint, releasing the scroll lock", () => {
    const listeners: Array<(event: { matches: boolean }) => void> = [];
    const query = {
      matches: false,
      media: "(min-width: 80rem)",
      addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.push(listener),
      removeEventListener: () => {},
    };
    const matchMedia = vi.fn(() => query);
    Object.defineProperty(window, "matchMedia", { configurable: true, value: matchMedia });
    try {
      renderChat();
      fireEvent.click(screen.getByRole("button", { name: "Details" }));
      expect(screen.getByRole("dialog", { name: "Ticket details" })).toBeInTheDocument();
      expect(document.body.style.overflow).toBe("hidden");

      act(() => {
        query.matches = true;
        for (const listener of listeners) listener({ matches: true });
      });

      expect(matchMedia).toHaveBeenCalledWith("(min-width: 80rem)");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(document.body.style.overflow).not.toBe("hidden");
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  it("hides the Details button on wide screens, where details stay in the right column", () => {
    renderChat();

    expect(screen.getByRole("button", { name: "Details" }).className).toMatch(/xl:hidden/);
    // One copy of the forms: the sheet and the column are the same element.
    expect(screen.getAllByText("Status form here")).toHaveLength(1);
  });
});
