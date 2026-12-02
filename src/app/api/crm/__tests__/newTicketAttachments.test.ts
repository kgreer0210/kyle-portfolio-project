import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  created: 0,
  scheduled: [] as Array<() => unknown>,
  result: null as Record<string, unknown> | null,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    world.scheduled.push(task);
  },
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiClientUser: async () => ({
    user: { id: "user-1" },
    profile: { email: "jane@acme.com" },
    membership: { organization_id: "org-1", organizations: { name: "Acme", billing_type: null } },
  }),
}));
vi.mock("@/lib/ticketDesk/production", () => ({
  createProductionTicketDesk: () => ({
    createPortalTicket: async () => {
      world.created += 1;
      return world.result;
    },
  }),
}));

import { POST } from "@/app/api/crm/tickets/route";

function createTicket() {
  const form = new FormData();
  form.set("title", "Contact form broken");
  form.set("description", "Submissions aren't arriving.");
  form.append("attachments", new File([new Uint8Array(10)], "screenshot.png", { type: "image/png" }));
  return POST(new NextRequest("http://localhost/api/crm/tickets", { method: "POST", body: form }));
}

describe("new portal tickets with attachments", () => {
  beforeEach(() => {
    world.created = 0;
    world.scheduled.length = 0;
    const followUp = async () => {};
    world.result = {
      status: "created",
      ticket: { id: "ticket-1" },
      followUp,
      attachmentsFailed: false,
    };
  });

  it("creates the Ticket and schedules its follow-up", async () => {
    const response = await createTicket();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ticketId: "ticket-1" });
    expect(world.scheduled).toHaveLength(1);
  });

  it("answers 201 with an attachment error, and still schedules the follow-up, when only the upload failed", async () => {
    world.result = { ...world.result, attachmentsFailed: true };
    const response = await createTicket();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      ticketId: "ticket-1",
      attachmentError: expect.stringMatching(/ticket was created, but the attachments didn't upload/),
    });
    expect(world.scheduled).toHaveLength(1);
  });

  it("refuses attachments the desk rejected before saving anything", async () => {
    world.result = { status: "invalid_attachments", error: "You can attach up to 5 files." };
    const response = await createTicket();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "You can attach up to 5 files." });
    expect(world.scheduled).toEqual([]);
  });
});
