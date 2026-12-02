import { describe, expect, it } from "vitest";
import { planTicketStatusChange } from "@/lib/ticketStatus";

const now = "2026-12-02T12:00:00.000Z";

describe("planTicketStatusChange", () => {
  it("moving to Done records when and sends the client one Done notice", () => {
    expect(planTicketStatusChange("open", "done", now)).toEqual({
      kind: "change",
      update: { status: "done", done_at: now, last_activity_at: now },
      notifyClientDone: true,
    });
    expect(planTicketStatusChange("waiting_on_client", "done", now)).toMatchObject({
      kind: "change",
      notifyClientDone: true,
    });
  });

  it("no other change emails the client", () => {
    expect(planTicketStatusChange("open", "waiting_on_client", now)).toEqual({
      kind: "change",
      update: { status: "waiting_on_client", done_at: null, last_activity_at: now },
      notifyClientDone: false,
    });
    expect(planTicketStatusChange("done", "open", now)).toEqual({
      kind: "change",
      update: { status: "open", done_at: null, last_activity_at: now },
      notifyClientDone: false,
    });
  });

  it("setting the current state again does nothing, so Done is never re-sent", () => {
    expect(planTicketStatusChange("done", "done", now)).toEqual({ kind: "unchanged" });
  });

  it("rejects anything but the three Ticket states", () => {
    for (const legacy of ["new", "in_progress", "resolved", "closed", "", undefined]) {
      expect(planTicketStatusChange("open", legacy, now)).toEqual({ kind: "invalid" });
    }
  });
});
