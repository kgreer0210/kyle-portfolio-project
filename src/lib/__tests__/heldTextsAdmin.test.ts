import { describe, expect, it } from "vitest";
import { arrangeHeldConversations, type HeldConversationRow } from "@/lib/heldTextsAdmin";

// The admin held-text tab (#181): open conversations first, then the
// settled ones for the record, each with its texts and Kyle's answers in order.
function row(overrides: Partial<HeldConversationRow>): HeldConversationRow {
  return {
    id: "held-1",
    number: 1,
    state: "held",
    held_at: "2026-12-02T15:00:00.000Z",
    approved_at: null,
    answered_at: null,
    ignored_at: null,
    ticket_id: null,
    organizations: { name: "Acme" },
    held_texts: [],
    held_answers: [],
    ...overrides,
  };
}

describe("arrangeHeldConversations", () => {
  it("lists open conversations first, newest first, then settled ones by when they settled", () => {
    const list = arrangeHeldConversations([
      row({ id: "answered", number: 2, state: "answered", answered_at: "2026-12-03T09:00:00.000Z" }),
      row({ id: "old-open", number: 3, held_at: "2026-12-01T09:00:00.000Z" }),
      row({ id: "ignored", number: 4, state: "ignored", ignored_at: "2026-12-04T09:00:00.000Z" }),
      row({ id: "new-open", number: 5, held_at: "2026-12-03T09:00:00.000Z" }),
      row({ id: "approved", number: 6, state: "approved", approved_at: "2026-12-02T09:00:00.000Z", ticket_id: "t-1" }),
    ]);

    expect(list.map((conversation) => [conversation.id, conversation.label, conversation.open])).toEqual([
      ["new-open", "H5", true],
      ["old-open", "H3", true],
      ["ignored", "H4", false],
      ["answered", "H2", false],
      ["approved", "H6", false],
    ]);
    expect(list.find((conversation) => conversation.id === "approved")).toMatchObject({
      settledAt: "2026-12-02T09:00:00.000Z",
      ticketId: "t-1",
    });
  });

  it("puts each conversation's texts and answers in time order, with the client's name", () => {
    const [conversation] = arrangeHeldConversations([
      row({
        held_texts: [
          { id: "t2", from_number: "+14785550101", body: "It shows an error", received_at: "2026-12-02T15:05:00.000Z" },
          { id: "t1", from_number: "+14785550101", body: "The form is broken", received_at: "2026-12-02T15:00:00.000Z" },
        ],
        held_answers: [
          { id: "a2", body: "Try now", answered_at: "2026-12-02T17:00:00.000Z" },
          { id: "a1", body: "Looking", answered_at: "2026-12-02T16:00:00.000Z" },
        ],
      }),
    ]);

    expect(conversation.clientName).toBe("Acme");
    expect(conversation.texts.map((text) => text.body)).toEqual(["The form is broken", "It shows an error"]);
    expect(conversation.answers.map((answer) => answer.body)).toEqual(["Looking", "Try now"]);
  });

  it("names a client that's gone", () => {
    const [conversation] = arrangeHeldConversations([row({ organizations: null })]);
    expect(conversation.clientName).toBe("Unknown client");
  });
});
