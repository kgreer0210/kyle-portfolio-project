import { describe, expect, it } from "vitest";
import { ticketChatTimeline, ticketReplyDestination, type TicketChatSource } from "@/lib/ticketChat";

const now = new Date("2026-12-04T20:00:00.000Z"); // 3:00 PM in Georgia

const triageNote = [
  "AI TRIAGE (internal — not visible to the client)",
  "",
  "Summary: The footer link points to the old domain.",
  "",
  "Priority: High — the site is live",
  "Category: Bug fix (confidence: high)",
  "Work scope: small — one link",
  "Project scope: LIKELY OUT OF SCOPE (consider flagging as a change request) — not in the build",
  "Billing: billable",
  "",
  "Review before replying — AI suggestions may be wrong.",
].join("\n");

function source(overrides: Partial<TicketChatSource> = {}): TicketChatSource {
  return {
    ticket: {
      id: "ticket-12",
      channel: "text",
      description: "the footer link is wrong",
      createdAt: "2026-12-03T15:00:00.000Z",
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
        body: triageNote,
        visibility: "internal",
        isSystem: true,
        channel: "text",
        // Triage can finish a day after the Ticket opened (a later convert).
        createdAt: "2026-12-04T14:00:00.000Z",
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
        channel: "text",
        createdAt: "2026-12-04T15:03:00.000Z",
        byKyle: false,
        authorLabel: null,
      },
      {
        id: "msg-status",
        body: "Status changed from Open to Done.",
        visibility: "public",
        isSystem: true,
        channel: "text",
        createdAt: "2026-12-04T15:10:00.000Z",
        byKyle: false,
        authorLabel: null,
      },
    ],
    attachments: [
      { id: "att-root", messageId: null, visibility: "public", fileName: "shot.png", sizeLabel: "1 KB", href: "https://f/1" },
      { id: "att-note", messageId: "msg-note", visibility: "internal", fileName: "dns.txt", sizeLabel: null, href: "https://f/2" },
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
        sendFinishedAt: "2026-12-04T15:05:01.000Z",
        retried: true,
      },
      {
        // Try again: a new outbound text on the Ticket, with no Ticket message.
        id: "cm-retry",
        ticketMessageId: null,
        direction: "out",
        body: "On it",
        createdAt: "2026-12-04T15:05:00.000Z",
        deliveryStatus: "sent",
        deliveryErrorCode: null,
        sendFinishedAt: "2026-12-04T15:05:01.000Z",
        retried: false,
      },
    ],
    ...overrides,
  };
}

describe("ticketChatTimeline for the admin", () => {
  const items = ticketChatTimeline(source(), { audience: "admin", now });

  it("opens with the Ticket's first message, then one collapsed triage card where it opened", () => {
    expect(items.map((item) => item.id)).toEqual([
      "ticket-12:opened",
      "msg-triage",
      "msg-reply",
      "msg-note",
      "msg-client",
      "cm-retry",
      "msg-status",
    ]);
    expect(items[0]).toMatchObject({
      kind: "client_message",
      channel: "text",
      body: "the footer link is wrong",
      authorLabel: "Jane Doe",
      attachments: [{ id: "att-root", fileName: "shot.png" }],
    });
    // Shown under the day the Ticket opened, not the day triage finished.
    expect(items[1]).toMatchObject({
      kind: "triage_summary",
      summary: "The footer link points to the old domain.",
      flags: ["High priority", "Bug fix", "Likely out of scope"],
      detail: triageNote,
      dayKey: "2026-12-03",
    });
  });

  it("shows my text replies as texts with their delivery status, Try again resending the text", () => {
    expect(items.find((item) => item.id === "msg-reply")).toMatchObject({
      kind: "kyle_message",
      channel: "text",
      delivery: { state: "not_delivered", detail: "Unreachable phone", retryable: false },
    });
    expect(items.find((item) => item.id === "cm-retry")).toMatchObject({
      kind: "kyle_message",
      channel: "text",
      body: "On it",
      delivery: { state: "sent" },
    });
  });

  it("gives Try again the conversation text to resend", () => {
    const [reply] = ticketChatTimeline(
      source({
        messages: [source().messages[0]],
        texts: [{ ...source().texts![0], retried: false }],
      }),
      { audience: "admin", now },
    ).filter((item) => item.id === "msg-reply");
    expect(reply).toMatchObject({ delivery: { retryable: true, retryId: "cm-reply" } });
  });

  it("shows notes as private cards with their attachments, and status changes as events", () => {
    expect(items.find((item) => item.id === "msg-note")).toMatchObject({
      kind: "internal_note",
      body: "Check DNS first",
      attachments: [{ id: "att-note" }],
    });
    expect(items.find((item) => item.id === "msg-status")).toMatchObject({
      kind: "system_event",
      body: "Status changed from Open to Done.",
    });
    expect(items.find((item) => item.id === "msg-client")).toMatchObject({
      kind: "client_message",
      channel: "text",
      delivery: null,
    });
  });

  it("labels a reply emailed instead as Email", () => {
    const emailed = ticketChatTimeline(
      source({
        texts: [{ ...source().texts![0], deliveryStatus: "email_fallback", deliveryErrorCode: null }],
      }),
      { audience: "admin", now },
    ).find((item) => item.id === "msg-reply");
    expect(emailed).toMatchObject({ channel: "email", delivery: { state: "email_fallback" } });
  });

  it("shows a texted reply still going out (no status, claimed seconds ago) as Sending", () => {
    const sending = ticketChatTimeline(
      source({
        texts: [
          {
            ...source().texts![0],
            createdAt: "2026-12-04T19:59:40.000Z",
            deliveryStatus: null,
            deliveryErrorCode: null,
            sendFinishedAt: null,
            retried: false,
          },
        ],
      }),
      { audience: "admin", now },
    ).find((item) => item.id === "msg-reply");
    expect(sending).toMatchObject({ channel: "text", delivery: { state: "sending" } });
  });

  it("labels an old text reply with no record as a Text with no status", () => {
    const old = ticketChatTimeline(source({ texts: [] }), { audience: "admin", now }).find(
      (item) => item.id === "msg-reply",
    );
    expect(old).toMatchObject({ channel: "text", delivery: null });
  });

  it("labels replies on Portal, Email and Logged tickets by the Ticket's channel", () => {
    for (const channel of ["portal", "email", "logged"] as const) {
      const reply = ticketChatTimeline(
        source({ ticket: { ...source().ticket, channel }, texts: [] }),
        { audience: "admin", now },
      ).find((item) => item.id === "msg-reply");
      expect(reply).toMatchObject({ channel });
    }
  });
});

describe("ticketChatTimeline for the client", () => {
  const items = ticketChatTimeline(source(), { audience: "client", now });

  it("never includes notes, triage, delivery status or texts with no Ticket message", () => {
    expect(items.map((item) => item.id)).toEqual(["ticket-12:opened", "msg-reply", "msg-client", "msg-status"]);
    for (const item of items) {
      expect(item.kind).not.toBe("internal_note");
      expect(item.kind).not.toBe("triage_summary");
      if (item.kind === "client_message" || item.kind === "kyle_message") {
        expect(item.delivery ?? null).toBeNull();
        expect(item.ticket ?? null).toBeNull();
        expect(item.pending ?? false).toBe(false);
      }
    }
    expect(JSON.stringify(items)).not.toContain("dns.txt");
    expect(JSON.stringify(items)).not.toContain("AI TRIAGE");
  });

  it("ignores conversation texts even if a caller passes them", () => {
    expect(items.find((item) => item.id === "msg-reply")).toMatchObject({ channel: "text" });
    expect(JSON.stringify(items)).not.toContain("cm-");
  });
});

describe("ticketReplyDestination", () => {
  it("texts the number that last texted about a Text ticket", () => {
    expect(ticketReplyDestination({ channel: "text", textNumber: "+14785551234" })).toEqual({
      label: "Text client",
      sendLabel: "Text (478) …-1234",
      notice: null,
    });
  });

  it("emails when a Text ticket has no number to text", () => {
    expect(ticketReplyDestination({ channel: "text", textNumber: null })).toMatchObject({
      label: "Reply to client",
      sendLabel: "Email client",
    });
  });

  it("emails Portal and Email tickets", () => {
    for (const channel of ["portal", "email"] as const) {
      expect(ticketReplyDestination({ channel, textNumber: null })).toMatchObject({ sendLabel: "Email client" });
    }
  });

  it("saves a Logged ticket's reply without sending it", () => {
    expect(ticketReplyDestination({ channel: "logged", textNumber: null })).toEqual({
      label: "Reply",
      sendLabel: "Save reply",
      notice: "Logged ticket: the client never gets a message about it. Public replies show in their portal history but aren't sent.",
    });
  });
});
