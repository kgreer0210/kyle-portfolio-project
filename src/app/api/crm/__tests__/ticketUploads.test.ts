import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDesk } from "@/lib/ticketDesk/testing";
import { stagedAttachmentsField, type TicketUploadOwner } from "@/lib/ticketUploads";

const world = vi.hoisted(() => ({
  signedIn: true,
  userId: "",
  role: "client" as "client" | "admin",
  organizationId: "org-1" as string | null,
  test: null as unknown as ReturnType<typeof import("@/lib/ticketDesk/testing").createTestDesk>,
  scheduled: [] as Array<() => unknown>,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    world.scheduled.push(task);
  },
}));
const context = () => ({
  user: { id: world.userId },
  profile: { email: world.role === "admin" ? "kyle@kygrsolutions.com" : "jane@acme.com", role: world.role },
  supabase: {},
});
const membership = () =>
  world.organizationId
    ? { organization_id: world.organizationId, organizations: { name: "Acme", billing_type: null } }
    : null;
vi.mock("@/lib/api-auth", () => ({
  getApiAuthContext: async () => (world.signedIn ? context() : null),
  requireApiClientUser: async () => ({ ...context(), membership: membership() }),
}));
vi.mock("@/lib/auth", () => ({ getPrimaryOrganizationMembership: async () => membership() }));
vi.mock("@/lib/ticketDesk/production", () => ({ createProductionTicketDesk: () => world.test.desk }));
vi.mock("@/lib/ticketUploadProduction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ticketUploadProduction")>()),
  createProductionTicketUploads: () => world.test.uploads,
  sweepAbandonedTicketUploads: async () => {
    await world.test.uploads.sweepAbandoned();
  },
  withStagedAttachments: async (...args: [FormData, TicketUploadOwner, File[]]) =>
    (await import("@/lib/ticketUploadService")).readSubmittedAttachments(...args, () => world.test.uploads),
}));

import { POST as createTicket } from "@/app/api/crm/tickets/route";
import { POST as reply } from "@/app/api/crm/tickets/[ticketId]/messages/route";
import { POST as issue } from "@/app/api/crm/tickets/uploads/route";

const OWN = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
const OTHER = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";
const photo = { name: "IMG_2.HEIC", size: 8_000_000, type: "image/heic" };

const request = (path: string, body: BodyInit) =>
  new NextRequest(`http://example.test${path}`, { method: "POST", body });
const start = (body: unknown) => issue(request("/api/crm/tickets/uploads", JSON.stringify(body)));

async function upload(ticketId: string | null) {
  const response = await start({ ticketId, files: [photo] });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { uploads } = await response.json();
  world.test.store.uploadStorage.browserUpload(uploads[0].uploadUrl, photo.size);
  return uploads[0].claim as string;
}

function form(fields: Record<string, string>, claim?: string) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  if (claim) data.append(stagedAttachmentsField, claim);
  return data;
}
const sendReply = (data: FormData, ticketId = OWN) =>
  reply(request(`/api/crm/tickets/${ticketId}/messages`, data), { params: Promise.resolve({ ticketId }) });

let users = 0;
afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T15:00:10Z") });
  world.signedIn = true;
  world.userId = `user-${++users}`;
  world.role = "client";
  world.organizationId = "org-1";
  world.scheduled = [];
  world.test = createTestDesk();
  for (const id of ["org-1", "org-2"]) {
    world.test.store.addOrganization({ id, name: id, billingType: "monthly_plan", memberEmails: ["jane@acme.com"] });
  }
  world.test.store.seedTicket({ id: OWN, organizationId: "org-1" });
  world.test.store.seedTicket({ id: OTHER, organizationId: "org-2" });
});

describe("direct Ticket attachment uploads", () => {
  it("creates a Ticket with a directly uploaded file", async () => {
    const claim = await upload(null);
    const response = await createTicket(request("/api/crm/tickets", form({ title: "Broken", description: "See photo" }, claim)));
    expect(response.status).toBe(201);
    const { ticketId } = await response.json();
    expect(world.test.store.attachments).toEqual([
      expect.objectContaining({ ticketId, visibility: "public", fileNames: [photo.name] }),
    ]);
  });

  it("posts a client's reply with a directly uploaded file", async () => {
    expect((await sendReply(form({ body: "See photo" }, await upload(OWN)))).status).toBe(201);
    expect(world.test.store.attachments).toEqual([
      expect.objectContaining({ ticketId: OWN, visibility: "public", fileNames: [photo.name] }),
    ]);
  });

  it("keeps an admin's internal note attachment internal", async () => {
    world.role = "admin";
    world.organizationId = null;
    const claim = await upload(OTHER);
    expect((await sendReply(form({ body: "Check DNS", visibility: "internal" }, claim), OTHER)).status).toBe(201);
    expect(world.test.store.attachments).toEqual([
      expect.objectContaining({ ticketId: OTHER, organizationId: "org-2", visibility: "internal" }),
    ]);
  });

  it("saves nothing for another user's claim", async () => {
    const forReply = await upload(OWN);
    const forTicket = await upload(null);
    world.userId = "intruder";
    expect((await sendReply(form({ body: "Mine now" }, forReply))).status).toBe(400);
    expect((await createTicket(request("/api/crm/tickets", form({ title: "T", description: "D" }, forTicket)))).status).toBe(400);
    expect(world.test.store.messages).toEqual([]);
    expect(world.test.store.tickets.size).toBe(2);
  });

  it("saves one reply or Ticket when the same claim is submitted twice at once", async () => {
    const forReply = await upload(OWN);
    const replies = await Promise.all([1, 2].map(() => sendReply(form({ body: "See photo" }, forReply))));
    expect(replies.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(world.test.store.messages).toHaveLength(1);

    const forTicket = await upload(null);
    const tickets = await Promise.all(
      [1, 2].map(() => createTicket(request("/api/crm/tickets", form({ title: "T", description: "D" }, forTicket)))),
    );
    expect(tickets.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(world.test.store.tickets.size).toBe(3);
    expect(world.test.store.attachments).toHaveLength(2);
  });

  it("still accepts files sent in the form", async () => {
    const data = form({ body: "Old tab" });
    data.append("attachments", new File(["x"], "old.txt"));
    expect((await sendReply(data)).status).toBe(201);
    expect(world.test.store.attachments).toEqual([expect.objectContaining({ fileNames: ["old.txt"] })]);
  });

  it("issues URLs only to someone who may post there", async () => {
    expect((await start({ ticketId: OTHER, files: [photo] })).status).toBe(404);
    expect((await start({ ticketId: "nope", files: [photo] })).status).toBe(404);
    expect((await start({ ticketId: OWN, files: "x" })).status).toBe(400);
    expect((await start({ ticketId: OWN, files: Array(6).fill(photo) })).status).toBe(400);
    world.organizationId = null;
    expect((await start({ ticketId: null, files: [photo] })).status).toBe(403);
    world.role = "admin";
    expect((await start({ ticketId: null, files: [photo] })).status).toBe(403);
    world.signedIn = false;
    expect((await start({ ticketId: OWN, files: [photo] })).status).toBe(401);
  });

  it("rate limits each user", async () => {
    for (let i = 0; i < 10; i += 1) expect((await start({ ticketId: OWN, files: [photo] })).status).toBe(200);
    const limited = await start({ ticketId: OWN, files: [photo] });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });

  it("sweeps abandoned uploads after answering", async () => {
    await upload(OWN);
    world.test.clock.set(new Date(world.test.clock.now().getTime() + 4 * 3600_000).toISOString());
    world.scheduled = [];
    await start({ ticketId: OWN, files: [photo] });
    for (const task of world.scheduled) await task();
    expect(world.test.store.uploadStorage.objects.size).toBe(0);
  });
});
