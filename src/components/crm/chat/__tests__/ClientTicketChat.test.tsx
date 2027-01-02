// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import ClientTicketChat from "../ClientTicketChat";
import { ticketChatTimeline, type TicketChatSource } from "@/lib/ticketChat";

const TICKET = "9a8b7c6d-1111-4222-8333-444455556666";
const now = new Date("2026-12-04T20:00:00.000Z");

// Everything the admin sees on this Ticket: notes, triage, a text with a
// failed delivery, a Try again resend and an internal attachment.
const source: TicketChatSource = {
  ticket: {
    id: TICKET,
    channel: "text",
    description: "the footer link is wrong",
    createdAt: "2026-12-04T15:00:00.000Z",
    openedByKyle: false,
    openerLabel: "Jane Doe",
  },
  messages: [
    {
      id: "msg-reply",
      body: "On it",
      visibility: "public",
      isSystem: false,
      channel: "portal",
      createdAt: "2026-12-04T15:01:00.000Z",
      byKyle: true,
      authorLabel: "Kyle Greer",
    },
    {
      id: "msg-triage",
      body: "AI TRIAGE (internal — not visible to the client)\n\nSummary: Footer link points to the old domain.",
      visibility: "internal",
      isSystem: true,
      channel: "text",
      createdAt: "2026-12-04T15:00:30.000Z",
      byKyle: false,
      authorLabel: null,
    },
    {
      id: "msg-note",
      body: "Check DNS first",
      visibility: "internal",
      isSystem: false,
      channel: "portal",
      createdAt: "2026-12-04T15:02:00.000Z",
      byKyle: true,
      authorLabel: "Kyle Greer",
    },
    {
      id: "msg-client",
      body: "thanks!",
      visibility: "public",
      isSystem: false,
      channel: "portal",
      createdAt: "2026-12-04T15:03:00.000Z",
      byKyle: false,
      authorLabel: "Jane Doe",
    },
  ],
  attachments: [
    { id: "att-note", messageId: "msg-note", visibility: "internal", fileName: "dns.txt", sizeLabel: null, href: "https://f/2" },
    { id: "att-client", messageId: "msg-client", visibility: "public", fileName: "shot.png", sizeLabel: "1 KB", href: "https://f/1" },
  ],
  texts: [
    {
      id: "cm-reply",
      ticketMessageId: "msg-reply",
      direction: "out",
      body: "On it",
      createdAt: "2026-12-04T15:01:00.000Z",
      deliveryStatus: "undelivered",
      deliveryErrorCode: "30003",
      sendFinishedAt: "2026-12-04T15:01:01.000Z",
      retried: false,
    },
    {
      id: "cm-only",
      ticketMessageId: null,
      direction: "out",
      body: "Conversation-only resend",
      createdAt: "2026-12-04T15:05:00.000Z",
      deliveryStatus: "sent",
      deliveryErrorCode: null,
      sendFinishedAt: "2026-12-04T15:05:01.000Z",
      retried: false,
    },
  ],
};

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

function renderChat(items = ticketChatTimeline(source, { audience: "client", now })) {
  return render(<ClientTicketChat ticketId={TICKET} heading={<h1>Footer link</h1>} items={items} />);
}

function slots(count = 1) {
  return new Response(JSON.stringify({
    uploads: Array.from({ length: count }, (_, i) => ({
      uploadUrl: `https://storage.test/upload/${i}?token=t`,
      contentType: "image/png",
      claim: `claim-${i}`,
    })),
  }));
}

describe("ClientTicketChat", () => {
  it("never shows notes, triage, delivery status or conversation-only texts", () => {
    const { container } = renderChat();
    const page = container.textContent ?? "";
    for (const hidden of [
      "Check DNS",
      "AI triage",
      "AI TRIAGE",
      "Internal note",
      "Only you see this",
      "dns.txt",
      "Not delivered",
      "Delivered",
      "Sent",
      "Try again",
      "Conversation-only resend",
      "Pending",
    ]) {
      expect(page).not.toContain(hidden);
    }
    expect(container.querySelector("[data-private]")).toBeNull();
    expect(screen.queryByTestId("lock-icon")).toBeNull();
  });

  it("still hides admin-only items if a caller passes the admin timeline", () => {
    const { container } = renderChat(ticketChatTimeline(source, { audience: "admin", now }));
    const page = container.textContent ?? "";
    for (const hidden of ["Check DNS", "AI triage", "Not delivered", "Try again"]) {
      expect(page).not.toContain(hidden);
    }
  });

  it("puts the client's messages on the right and Kyle's on the left, with times", () => {
    const { container } = renderChat();
    const side = (id: string) => container.querySelector(`[data-chat-item="${id}"]`)?.getAttribute("data-side");
    expect(side(`${TICKET}:opened`)).toBe("end");
    expect(side("msg-client")).toBe("end");
    expect(side("msg-reply")).toBe("start");
    const reply = container.querySelector('[data-chat-item="msg-reply"]') as HTMLElement;
    expect(within(reply).getByText("On it")).toBeTruthy();
    expect(reply.querySelector("time")?.textContent).toMatch(/\d{1,2}:\d{2} [AP]M/);
    expect(screen.getByRole("link", { name: /shot\.png/ })).toBeTruthy();
  });

  it("offers one reply box that goes to Kyle, with no internal note switch or AI draft", () => {
    renderChat();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByText(/Draft with AI/)).toBeNull();
    expect(screen.getByRole("button", { name: "Send to Kyle" })).toBeTruthy();
    expect(screen.getByLabelText("Attach files")).toBeTruthy();
  });

  it("posts the reply and files to the Ticket's reply route, never with a visibility, then refreshes", async () => {
    fetchMock
      .mockResolvedValueOnce(slots())
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201 }));
    renderChat();
    const file = new File(["png"], "screen.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Attach files"), { target: { files: [file] } });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  still broken on mobile  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Kyle" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const [issueUrl, issueInit] = fetchMock.mock.calls[0];
    expect(issueUrl).toBe("/api/crm/tickets/uploads");
    expect(JSON.parse(issueInit.body)).toEqual({
      ticketId: TICKET,
      files: [{ name: "screen.png", size: 3, type: "image/png" }],
    });
    const [uploadUrl, uploadInit] = fetchMock.mock.calls[1];
    expect(uploadUrl).toBe("https://storage.test/upload/0?token=t");
    expect(uploadInit.method).toBe("PUT");
    expect(uploadInit.body.byteLength).toBe(file.size);
    const [url, init] = fetchMock.mock.calls[2];
    expect(url).toBe(`/api/crm/tickets/${TICKET}/messages`);
    const form = init.body as FormData;
    expect(form.get("body")).toBe("still broken on mobile");
    expect(form.has("visibility")).toBe(false);
    expect(form.has("attachments")).toBe(false);
    expect(form.getAll("stagedAttachments")).toEqual(["claim-0"]);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it.each([
    ["storage refuses the file", () => fetchMock.mockResolvedValueOnce(slots()).mockResolvedValueOnce(new Response("", { status: 400 })), /screen\.png/],
    ["the connection drops", () => fetchMock.mockRejectedValueOnce(new TypeError("Load failed")), /connection/],
    ["uploads are rate limited", () => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Too many uploads." }), { status: 429 })), /Too many uploads/],
  ])("keeps the draft and files and posts nothing when %s", async (_label, arrange, message) => {
    arrange();
    renderChat();
    const file = new File(["png"], "screen.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Attach files"), { target: { files: [file] } });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Kyle" }));

    expect((await screen.findByRole("alert")).textContent).toMatch(message);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("hello");
    expect(screen.getByText("screen.png")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/messages"))).toBe(false);

    fetchMock
      .mockResolvedValueOnce(slots())
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201 }));
    fireEvent.click(screen.getByRole("button", { name: "Send to Kyle" }));
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });

  it("keeps the draft and shows the error when the reply fails", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Ticket not found." }), { status: 404 }));
    renderChat();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Kyle" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Ticket not found.");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("hello");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("says so when the reply went but its files didn't", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, attachmentError: "Your reply was sent, but the attachments didn't upload." }), {
        status: 201,
      }),
    );
    renderChat();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Kyle" }));
    expect((await screen.findByRole("status")).textContent).toContain("attachments didn't upload");
  });

  it("rejects too many files before sending", async () => {
    renderChat();
    const files = Array.from({ length: 20 }, (_, index) => new File(["x"], `f${index}.txt`));
    fireEvent.change(screen.getByLabelText("Attach files"), { target: { files } });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Kyle" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
