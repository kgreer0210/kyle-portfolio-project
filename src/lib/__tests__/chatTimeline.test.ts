import { describe, expect, it } from "vitest";
import { chatItemTime, inboxChatTimeline, textDestinationLabel } from "@/lib/chatTimeline";
import type { InboxConversation } from "@/lib/inbox";

const now = new Date("2026-12-04T20:00:00.000Z"); // 3:00 PM in Georgia

describe("chat times", () => {
  it("labels times and days in Kyle's time zone, with Today and Yesterday", () => {
    expect(chatItemTime("a", "2026-12-04T15:05:00.000Z", now)).toEqual({
      id: "a",
      at: "2026-12-04T15:05:00.000Z",
      timeLabel: "10:05 AM",
      dayKey: "2026-12-04",
      dayLabel: "Today",
    });
    // 1 AM UTC on the 4th is still the 3rd in Georgia.
    expect(chatItemTime("b", "2026-12-04T01:00:00.000Z", now)).toMatchObject({
      timeLabel: "8:00 PM",
      dayKey: "2026-12-03",
      dayLabel: "Yesterday",
    });
    expect(chatItemTime("c", "2026-11-20T15:00:00.000Z", now)).toMatchObject({
      dayKey: "2026-11-20",
      dayLabel: "Fri, Nov 20, 2026",
    });
  });
});

describe("textDestinationLabel", () => {
  it("names the number by area code and last four", () => {
    expect(textDestinationLabel("+14785551234")).toBe("Text (478) …-1234");
    expect(textDestinationLabel("+447700900123")).toBe("Text …0123");
  });
});

describe("inboxChatTimeline", () => {
  const conversation: InboxConversation = {
    organizationId: "org-1",
    organizationName: "Acme",
    replyNumber: "+14785550101",
    pendingGroupId: "group-1",
    openGroup: null,
    texts: [
      {
        id: "cm-1",
        direction: "in",
        body: "the footer link is wrong",
        fromNumber: "+14785550101",
        contactName: "Jane Doe",
        createdAt: "2026-12-04T15:00:00.000Z",
        pendingState: null,
        pendingGroupId: null,
        ticket: { id: "ticket-12", number: 12 },
      },
      {
        id: "cm-2",
        direction: "out",
        body: "On it",
        fromNumber: null,
        contactName: null,
        createdAt: "2026-12-04T15:01:00.000Z",
        pendingState: null,
        pendingGroupId: null,
        ticket: null,
      },
      {
        id: "cm-3",
        direction: "in",
        body: "thanks!",
        fromNumber: "+14785550199",
        contactName: null,
        createdAt: "2026-12-04T15:02:00.000Z",
        pendingState: "pending",
        pendingGroupId: "group-1",
        ticket: null,
      },
    ],
  };

  it("turns client texts into left-side text messages and mine into right-side ones", () => {
    const items = inboxChatTimeline(conversation, now);

    expect(items).toEqual([
      expect.objectContaining({
        id: "cm-1",
        kind: "client_message",
        channel: "text",
        body: "the footer link is wrong",
        authorLabel: "Jane Doe",
        ticket: { id: "ticket-12", number: 12, href: "/admin/tickets/ticket-12" },
        pending: false,
        attachments: [],
        timeLabel: "10:00 AM",
      }),
      expect.objectContaining({ id: "cm-2", kind: "kyle_message", channel: "text", ticket: null }),
      expect.objectContaining({
        id: "cm-3",
        kind: "client_message",
        authorLabel: "(478) …-0199",
        pending: true,
      }),
    ]);
  });
});
