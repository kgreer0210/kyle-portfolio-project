import { describe, expect, it } from "vitest";
import { chatItemTime, inboxChatTimeline, textChatDelivery, textDestinationLabel } from "@/lib/chatTimeline";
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
    seen: null,
    pendingGroupId: "group-1",
    openGroup: null,
    earlierGroups: [],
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
        deliveryStatus: null,
        deliveryErrorCode: null,
        sendFinishedAt: null,
        retried: false,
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
        deliveryStatus: "delivered",
        deliveryErrorCode: null,
        sendFinishedAt: null,
        retried: false,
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
        deliveryStatus: null,
        deliveryErrorCode: null,
        sendFinishedAt: null,
        retried: false,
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
      expect.objectContaining({
        id: "cm-2",
        kind: "kyle_message",
        channel: "text",
        ticket: null,
        delivery: { state: "delivered" },
      }),
      expect.objectContaining({
        id: "cm-3",
        kind: "client_message",
        authorLabel: "(478) …-0199",
        pending: true,
      }),
    ]);
  });
});

describe("textChatDelivery", () => {
  const text = (deliveryStatus: Parameters<typeof textChatDelivery>[0]["deliveryStatus"], extra = {}) => ({
    deliveryStatus,
    deliveryErrorCode: null,
    retried: false,
    // Claimed and finished well before `now`.
    createdAt: "2026-12-04T10:00:00.000Z",
    sendFinishedAt: "2026-12-04T10:00:01.000Z",
    ...extra,
  });

  it("shows Twilio's progress as Sending, Sent and Delivered", () => {
    for (const status of ["queued", "accepted", "sending"] as const) {
      expect(textChatDelivery(text(status), now)).toEqual({ state: "sending" });
    }
    expect(textChatDelivery(text("sent"), now)).toEqual({ state: "sent" });
    expect(textChatDelivery(text("delivered"), now)).toEqual({ state: "delivered" });
  });

  it("shows a failed or undelivered text as Not delivered, with why and Try again", () => {
    expect(textChatDelivery(text("undelivered", { deliveryErrorCode: "30003" }), now)).toEqual({
      state: "not_delivered",
      detail: "Unreachable phone",
      retryable: true,
    });
    expect(textChatDelivery(text("failed", { deliveryErrorCode: "12345" }), now)).toEqual({
      state: "not_delivered",
      detail: "Twilio error 12345",
      retryable: true,
    });
    expect(textChatDelivery(text("failed"), now)).toEqual({ state: "not_delivered", detail: null, retryable: true });
  });

  it("says Status unknown for a text with no status (its outcome was lost), never a plain bubble", () => {
    expect(textChatDelivery(text(null), now)).toEqual({ state: "unknown" });
  });

  it("says Sending for a text with no status whose send is still under way (claimed under 60 seconds ago)", () => {
    const at = (secondsAgo: number) => new Date(now.getTime() - secondsAgo * 1000).toISOString();
    expect(textChatDelivery(text(null, { createdAt: at(30), sendFinishedAt: null }), now)).toEqual({
      state: "sending",
    });
    // Its request died: still unfinished a minute on.
    expect(textChatDelivery(text(null, { createdAt: at(90), sendFinishedAt: null }), now)).toEqual({
      state: "unknown",
    });
    // Finished with no status: the send timed out.
    expect(textChatDelivery(text(null, { createdAt: at(30), sendFinishedAt: at(5) }), now)).toEqual({
      state: "unknown",
    });
  });

  it("offers Try again once: not on a text already retried", () => {
    expect(textChatDelivery(text("failed", { retried: true }), now)).toMatchObject({ retryable: false });
  });

  it("shows a Ticket reply emailed instead", () => {
    expect(textChatDelivery(text("email_fallback"), now)).toEqual({ state: "email_fallback" });
  });
});

describe("inboxChatTimeline: a Ticket reply sent by email instead", () => {
  it("is an Email message, not a text", () => {
    const [item] = inboxChatTimeline(
      {
        organizationId: "org-1",
        organizationName: "Acme",
        replyNumber: null,
        seen: null,
        pendingGroupId: null,
        openGroup: null,
        earlierGroups: [],
        texts: [
          {
            id: "cm-7",
            direction: "out",
            body: "Fixed.",
            fromNumber: null,
            contactName: null,
            createdAt: "2026-12-04T15:00:00.000Z",
            pendingState: null,
            pendingGroupId: null,
            ticket: { id: "ticket-12", number: 12 },
            deliveryStatus: "email_fallback",
            deliveryErrorCode: null,
            sendFinishedAt: "2026-12-04T15:00:01.000Z",
            retried: false,
          },
        ],
      },
      now,
    );
    expect(item).toMatchObject({ kind: "kyle_message", channel: "email", delivery: { state: "email_fallback" } });
  });
});
