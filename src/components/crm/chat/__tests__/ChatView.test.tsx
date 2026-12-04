// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ChatView from "../ChatView";
import ChatComposer from "../ChatComposer";
import type { ChatDelivery, ChatTimelineItem } from "../types";

const day1 = { dayKey: "2026-12-03", dayLabel: "Yesterday" };
const day2 = { dayKey: "2026-12-04", dayLabel: "Today" };

const timeline: ChatTimelineItem[] = [
  {
    id: "m1",
    kind: "client_message",
    channel: "text",
    body: "is the site down?",
    at: "2026-12-03T15:00:00.000Z",
    timeLabel: "10:00 AM",
    ...day1,
    authorLabel: "Jane Doe",
    attachments: [],
    ticket: { id: "t-12", number: 12, href: "/admin/tickets/t-12" },
  },
  {
    id: "m2",
    kind: "kyle_message",
    channel: "text",
    body: "Looking now",
    at: "2026-12-03T15:05:00.000Z",
    timeLabel: "10:05 AM",
    ...day1,
    attachments: [],
  },
  {
    id: "m3",
    kind: "client_message",
    channel: "portal",
    body: "Here's the logo",
    at: "2026-12-04T14:00:00.000Z",
    timeLabel: "9:00 AM",
    ...day2,
    attachments: [{ id: "a1", fileName: "logo.png", sizeLabel: "12 KB", href: "https://files.test/logo.png" }],
  },
  {
    id: "m4",
    kind: "client_message",
    channel: "text",
    body: "thanks!",
    at: "2026-12-04T15:00:00.000Z",
    timeLabel: "10:00 AM",
    ...day2,
    attachments: [],
    pending: true,
  },
];

afterEach(() => {
  cleanup();
});

function bubble(text: string) {
  return screen.getByText(text).closest("[data-chat-item]") as HTMLElement;
}

describe("ChatView in admin mode", () => {
  function outbound(id: string, delivery: ChatDelivery, channel: "text" | "email" = "text"): ChatTimelineItem {
    return {
      id,
      kind: "kyle_message",
      channel,
      body: `reply ${id}`,
      at: "2026-12-04T15:00:00.000Z",
      timeLabel: "10:00 AM",
      ...day2,
      attachments: [],
      delivery,
    };
  }

  it("labels each outbound text's delivery status", () => {
    render(
      <ChatView
        mode="admin"
        items={[
          outbound("d1", { state: "sending" }),
          outbound("d2", { state: "sent" }),
          outbound("d3", { state: "delivered" }),
          outbound("d4", { state: "not_delivered", detail: "Unreachable phone", retryable: true }),
          outbound("d5", { state: "email_fallback" }, "email"),
          outbound("d6", { state: "unknown" }),
        ]}
        onRetry={() => {}}
      />,
    );

    expect(within(bubble("reply d1")).getByText("Sending")).toBeInTheDocument();
    expect(within(bubble("reply d2")).getByText("Sent")).toBeInTheDocument();
    expect(within(bubble("reply d3")).getByText("Delivered")).toBeInTheDocument();
    const notDelivered = within(bubble("reply d4")).getByText(/Not delivered/);
    expect(notDelivered).toHaveTextContent("Not delivered · Unreachable phone");
    expect(notDelivered.className).toMatch(/text-red/);
    expect(within(bubble("reply d5")).getByText("Sent by email instead")).toBeInTheDocument();
    expect(within(bubble("reply d5")).getByText("Email")).toBeInTheDocument();
    expect(within(bubble("reply d6")).getByText("Status unknown")).toBeInTheDocument();
  });

  it("offers Try again only on a retryable text, and passes its ID", () => {
    const onRetry = vi.fn();
    render(
      <ChatView
        mode="admin"
        items={[
          outbound("d4", { state: "not_delivered", retryable: true }),
          outbound("d6", { state: "not_delivered", retryable: false }),
          outbound("d3", { state: "delivered" }),
        ]}
        onRetry={onRetry}
      />,
    );

    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
    fireEvent.click(within(bubble("reply d4")).getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledWith("d4");
  });

  it("passes the text to resend when Try again's target isn't the bubble's own", () => {
    const onRetry = vi.fn();
    render(
      <ChatView
        mode="admin"
        items={[outbound("ticket-msg-1", { state: "not_delivered", retryable: true, retryId: "cm-1" })]}
        onRetry={onRetry}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledWith("cm-1");
  });

  it("shows an internal note as a centered amber card with a lock and Only you see this", () => {
    render(
      <ChatView
        mode="admin"
        items={[
          {
            id: "n1",
            kind: "internal_note",
            body: "Check DNS first",
            authorLabel: "Kyle Greer",
            attachments: [{ id: "a9", fileName: "dns.txt", sizeLabel: null, href: "https://files.test/dns.txt" }],
            at: "2026-12-04T16:00:00.000Z",
            timeLabel: "11:00 AM",
            ...day2,
          },
        ]}
      />,
    );

    const card = bubble("Check DNS first");
    expect(card).toHaveAttribute("data-side", "center");
    expect(card).toHaveAttribute("data-private", "note");
    expect(card.className).toMatch(/justify-center/);
    expect(within(card).getByText(/Only you see this/)).toBeInTheDocument();
    expect(within(card).getByTestId("lock-icon")).toBeInTheDocument();
    expect(within(card).getByText("Internal note")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "dns.txt" })).toBeInTheDocument();
    expect(within(card).getByText("11:00 AM")).toBeInTheDocument();
    expect(card.innerHTML).toMatch(/amber/);
  });

  it("shows AI triage as one collapsed card, its full note one tap away", () => {
    render(
      <ChatView
        mode="admin"
        items={[
          {
            id: "tr1",
            kind: "triage_summary",
            summary: "The footer link points to the old domain.",
            flags: ["High priority", "Likely out of scope"],
            detail: "AI TRIAGE\n\nMissing info:\n- which page",
            at: "2026-12-04T16:01:00.000Z",
            timeLabel: "11:01 AM",
            ...day2,
          },
        ]}
      />,
    );

    const card = screen.getByText("AI triage").closest("[data-chat-item]") as HTMLElement;
    expect(card).toHaveAttribute("data-side", "center");
    const details = card.querySelector("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(within(card).getByText("The footer link points to the old domain.")).toBeInTheDocument();
    expect(within(card).getByText("High priority")).toBeInTheDocument();
    expect(within(card).getByText(/Only you see this/)).toBeInTheDocument();
    expect(details.textContent).toContain("Missing info:");
  });

  it("puts client messages on the left and mine on the right, each with its time", () => {
    render(<ChatView mode="admin" items={timeline} />);

    expect(bubble("is the site down?")).toHaveAttribute("data-side", "start");
    expect(bubble("Looking now")).toHaveAttribute("data-side", "end");
    expect(within(bubble("is the site down?")).getByText("10:00 AM")).toBeInTheDocument();
    expect(within(bubble("Looking now")).getByText("10:05 AM")).toBeInTheDocument();
  });

  it("separates days, oldest first, newest at the bottom", () => {
    render(<ChatView mode="admin" items={timeline} />);

    const log = screen.getByRole("log");
    const order = Array.from(log.querySelectorAll("[data-chat-day], [data-chat-item]")).map(
      (node) => node.getAttribute("data-chat-day") ?? node.getAttribute("data-chat-item"),
    );
    expect(order).toEqual(["Yesterday", "m1", "m2", "Today", "m3", "m4"]);
  });

  it("labels each message's channel", () => {
    render(<ChatView mode="admin" items={timeline} />);

    expect(within(bubble("is the site down?")).getByText("Text")).toBeInTheDocument();
    expect(within(bubble("Here's the logo")).getByText("Portal")).toBeInTheDocument();
  });

  it("links a text that belongs to a Ticket with a #12 chip", () => {
    render(<ChatView mode="admin" items={timeline} />);

    const chip = within(bubble("is the site down?")).getByRole("link", { name: "#12" });
    expect(chip).toHaveAttribute("href", "/admin/tickets/t-12");
  });

  it("still shows attachments", () => {
    render(<ChatView mode="admin" items={timeline} />);

    expect(within(bubble("Here's the logo")).getByRole("link", { name: /logo\.png/ })).toHaveAttribute(
      "href",
      "https://files.test/logo.png",
    );
  });

  it("highlights pending texts", () => {
    render(<ChatView mode="admin" items={timeline} />);

    expect(bubble("thanks!")).toHaveAttribute("data-pending", "true");
    expect(within(bubble("thanks!")).getByText("Pending")).toBeInTheDocument();
    expect(bubble("Looking now")).not.toHaveAttribute("data-pending");
  });

  it("shows the action bar above the reply box", () => {
    render(
      <ChatView
        mode="admin"
        items={timeline}
        actionBar={<button type="button">No reply needed</button>}
        composer={<textarea aria-label="Reply" />}
      />,
    );

    const action = screen.getByRole("button", { name: "No reply needed" });
    const reply = screen.getByLabelText("Reply");
    expect(action.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("scrolls the log to the newest message on open, in JS", () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get: () => 900 });
    try {
      render(<ChatView mode="admin" items={timeline} />);
      expect(screen.getByRole("log").scrollTop).toBe(900);
    } finally {
      if (scrollHeight) Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
    }
  });

  it("sizes itself to the viewport below where it starts", () => {
    render(<ChatView mode="admin" items={timeline} bottomGap="1.5rem" />);

    const section = screen.getByRole("log").closest("section")!;
    expect(section).toHaveClass("chat-view-height");
    expect(section.style.getPropertyValue("--chat-top")).toBe("calc(0px + 1.5rem)");
    // No visual viewport API: the CSS vh/svh/dvh chain alone sizes it.
    expect(section.style.height).toBe("");
  });

  it("follows the visible viewport when the keyboard opens over a fixed layout viewport (iOS)", () => {
    const viewport = Object.assign(new EventTarget(), { height: 700, offsetTop: 0 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    try {
      const { unmount } = render(<ChatView mode="admin" items={timeline} bottomGap="1.5rem" />);
      const section = screen.getByRole("log").closest("section")!;
      expect(section.style.height).toBe("calc(700px - 1.5rem)");

      // The keyboard opens: the visual viewport shrinks, the layout viewport doesn't.
      act(() => {
        viewport.height = 380;
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(window.innerHeight).toBe(800);
      expect(section.style.height).toBe("calc(380px - 1.5rem)");

      // Safari scrolls the visual viewport to the focused box.
      act(() => {
        viewport.offsetTop = 120;
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(section.style.height).toBe("calc(500px - 1.5rem)");
      unmount();
    } finally {
      Reflect.deleteProperty(window, "visualViewport");
    }
  });

  it("measures its top and the visible bottom in the same (viewport) space, on a scrolled page below a header", () => {
    const viewport = Object.assign(new EventTarget(), { height: 700, offsetTop: 0 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    const scrollY = Object.getOwnPropertyDescriptor(window, "scrollY");
    Object.defineProperty(window, "scrollY", { configurable: true, value: 400 });
    let top = 150;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({ top }) as DOMRect);
    try {
      const { unmount } = render(<ChatView mode="admin" items={timeline} bottomGap="1.5rem" />);
      const section = screen.getByRole("log").closest("section")!;
      // 150px of header still on screen: the rest of the visible 700px, whatever the page's scroll.
      expect(section.style.height).toBe("calc(550px - 1.5rem)");

      // The page scrolls the header away: measured again on the window's scroll.
      act(() => {
        top = -40;
        window.dispatchEvent(new Event("scroll"));
      });
      expect(section.style.height).toBe("calc(700px - 1.5rem)");

      // The keyboard leaves less than the CSS min-height (22rem): the min-height
      // is clamped to what's visible, so the reply box stays above the keyboard.
      act(() => {
        top = 60;
        viewport.height = 260;
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(section.style.height).toBe("calc(200px - 1.5rem)");
      // (A calc() nested in min() serializes without its calc.)
      expect(section.style.minHeight).toBe("min(22rem, 200px - 1.5rem)");

      unmount();
      expect(section.style.height).toBe("");
      expect(section.style.minHeight).toBe("");
    } finally {
      rect.mockRestore();
      Reflect.deleteProperty(window, "visualViewport");
      if (scrollY) Object.defineProperty(window, "scrollY", scrollY);
      else Reflect.deleteProperty(window, "scrollY");
    }
  });
});

describe("ChatView in client mode", () => {
  it("puts the client's messages on the right and mine on the left", () => {
    render(<ChatView mode="client" items={timeline} />);

    expect(bubble("is the site down?")).toHaveAttribute("data-side", "end");
    expect(bubble("Looking now")).toHaveAttribute("data-side", "start");
  });

  it("never renders internal items, Ticket chips, pending state or delivery status", () => {
    const leaky: ChatTimelineItem[] = [
      ...timeline,
      {
        id: "n1",
        kind: "internal_note",
        body: "secret note",
        attachments: [],
        at: "2026-12-04T16:00:00.000Z",
        timeLabel: "11:00 AM",
        ...day2,
      },
      {
        id: "tr1",
        kind: "triage_summary",
        summary: "secret triage",
        flags: ["urgent"],
        at: "2026-12-04T16:01:00.000Z",
        timeLabel: "11:01 AM",
        ...day2,
      },
      {
        id: "m5",
        kind: "kyle_message",
        channel: "text",
        body: "sent one",
        attachments: [],
        delivery: { state: "delivered" },
        at: "2026-12-04T16:02:00.000Z",
        timeLabel: "11:02 AM",
        ...day2,
      },
    ];
    render(<ChatView mode="client" items={leaky} />);

    expect(screen.queryByText("secret note")).not.toBeInTheDocument();
    expect(screen.queryByText("secret triage")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "#12" })).not.toBeInTheDocument();
    expect(screen.queryByText("Pending")).not.toBeInTheDocument();
    expect(screen.queryByText("Delivered")).not.toBeInTheDocument();
  });
});

describe("ChatComposer", () => {
  const modes = [
    { key: "text", label: "Text client", sendLabel: "Text (478) …-1234" },
    { key: "note", label: "Internal note", sendLabel: "Save note", tone: "note" as const },
  ];

  it("names the destination on the send button", () => {
    render(<ChatComposer modes={modes.slice(0, 1)} onSend={async () => ({ ok: true })} />);

    expect(screen.getByRole("button", { name: "Text (478) …-1234" })).toBeInTheDocument();
  });

  it("sends the draft with one request ID per draft, clears it, and resets to the first mode", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const }));
    render(<ChatComposer modes={modes} onSend={onSend} />);

    fireEvent.click(screen.getByRole("radio", { name: "Internal note" }));
    expect(screen.getByRole("button", { name: "Save note" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "remember the logo" } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));

    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(""));
    expect(onSend).toHaveBeenCalledWith({
      mode: "note",
      body: "remember the logo",
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(screen.getByRole("radio", { name: "Text client" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Text (478) …-1234" })).toBeInTheDocument();
  });

  it("keeps the draft and shows why when it can't send, retrying with the same request ID", async () => {
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "Not sent: this number texted STOP." })
      .mockResolvedValueOnce({ ok: true });
    render(<ChatComposer modes={modes.slice(0, 1)} onSend={onSend} />);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent: this number texted STOP.");
    expect(screen.getByRole("textbox")).toHaveValue("hello");

    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][0].requestId).toBe(onSend.mock.calls[0][0].requestId);
  });

  it("ignores a second click while sending", async () => {
    let finish: (value: { ok: true }) => void = () => {};
    const onSend = vi.fn(() => new Promise<{ ok: true }>((resolve) => (finish = resolve)));
    render(<ChatComposer modes={modes.slice(0, 1)} onSend={onSend} />);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    const send = screen.getByRole("button", { name: "Text (478) …-1234" });
    fireEvent.click(send);
    fireEvent.click(send);
    finish({ ok: true });

    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(""));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("doesn't send on Ctrl+Enter while an IME is still composing", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const }));
    render(<ChatComposer modes={modes.slice(0, 1)} onSend={onSend} />);

    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "こんにちは" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });

  it("freezes the draft while it sends, so nothing typed meanwhile is lost", async () => {
    let finish: (value: { ok: true }) => void = () => {};
    const onSend = vi.fn(() => new Promise<{ ok: true }>((resolve) => (finish = resolve)));
    render(<ChatComposer modes={modes.slice(0, 1)} onSend={onSend} attachments />);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft A" } });
    fireEvent.click(screen.getByRole("button", { name: "Text (478) …-1234" }));

    expect(screen.getByRole("textbox")).toHaveAttribute("readonly");
    expect(screen.getByLabelText("Attach files")).toBeDisabled();
    finish({ ok: true });

    await waitFor(() => expect(screen.getByRole("textbox")).not.toHaveAttribute("readonly"));
    expect(screen.getByLabelText("Attach files")).not.toBeDisabled();
  });

  it("uses a 16px or larger text box so iOS Safari doesn't zoom", () => {
    render(<ChatComposer modes={modes} onSend={async () => ({ ok: true })} />);

    expect(screen.getByRole("textbox")).toHaveClass("text-base");
  });
});
