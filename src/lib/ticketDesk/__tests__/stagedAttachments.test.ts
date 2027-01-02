import { afterEach, describe, expect, it, vi } from "vitest";
import { maxTicketAttachmentBytes, maxTicketAttachmentsPerSubmission } from "@/lib/crm";
import { createTestDesk, created, testAdminEmail } from "@/lib/ticketDesk/testing";
import type { TicketUploadOwner } from "@/lib/ticketUploads";

const client = { id: "user-1", email: "jane@acme.com" };
const kyle = { id: "admin-1", email: testAdminEmail };
const HOUR = 60 * 60 * 1000;

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({
    id: "org-1",
    name: "Acme",
    billingType: "monthly_plan",
    memberEmails: [client.email],
  });
  const ticket = world.store.seedTicket({ organizationId: "org-1" });
  const owner: TicketUploadOwner = { userId: client.id, organizationId: "org-1", ticketId: ticket.id };
  return { ...world, ticket, owner };
}
type World = ReturnType<typeof setup>;

async function issue(world: World, owner: TicketUploadOwner, files = [{ name: "IMG_1.HEIC", size: 6_000_000, type: "image/heic" }]) {
  const issued = await world.uploads.issue(owner, files);
  if (issued.status !== "issued") throw new Error(`expected issued, got ${issued.error}`);
  return issued.uploads;
}

/** Issue slots and upload every file, as the browser does. */
async function upload(world: World, owner: TicketUploadOwner, files?: Array<{ name: string; size: number; type: string }>) {
  const slots = await issue(world, owner, files);
  for (const slot of slots) world.store.uploadStorage.browserUpload(slot.uploadUrl, 6_000_000);
  return slots.map((slot) => slot.claim);
}

async function claim(world: World, owner: TicketUploadOwner, claims: string[]) {
  const result = await world.uploads.claim(owner, claims);
  if (result.status !== "claimed") throw new Error(`expected claimed, got ${result.error}`);
  return result.files;
}

afterEach(() => vi.restoreAllMocks());

describe("staged Ticket attachments", () => {
  it("moves a reply's staged files onto the reply, with their real size", async () => {
    const world = setup();
    const claims = await upload(world, world.owner, [
      { name: "IMG_1.HEIC", size: 100, type: "image/heic" },
      { name: "notes", size: 100, type: "" },
    ]);
    const files = await claim(world, world.owner, claims);
    expect(files.map(({ name, size, type }) => ({ name, size, type }))).toEqual([
      { name: "IMG_1.HEIC", size: 6_000_000, type: "image/heic" },
      { name: "notes", size: 6_000_000, type: "" },
    ]);

    const result = await world.desk.recordClientReply({
      ticketId: world.ticket.id, author: client, body: "See photos", channel: "portal", files,
    });

    expect(result).toMatchObject({ status: "posted", attachmentsFailed: false });
    expect(world.store.attachments).toEqual([
      expect.objectContaining({ ticketId: world.ticket.id, visibility: "public", fileNames: ["IMG_1.HEIC", "notes"] }),
    ]);
    expect(world.store.uploadStorage.objects.size).toBe(0);
  });

  it("keeps an internal note's staged files internal", async () => {
    const world = setup();
    const owner = { ...world.owner, userId: kyle.id };
    const files = await claim(world, owner, await upload(world, owner));
    await world.desk.recordKyleReply({
      ticketId: world.ticket.id, author: kyle, body: "Check DNS", channel: "portal", visibility: "internal", files,
    });
    expect(world.store.attachments).toEqual([expect.objectContaining({ visibility: "internal", uploadedBy: kyle.id })]);
    expect(world.mailer.sent).toEqual([]);
  });

  it("attaches staged files to a new Ticket and tells triage their names", async () => {
    const world = setup();
    const owner = { ...world.owner, ticketId: null };
    const files = await claim(world, owner, await upload(world, owner));
    const result = created(await world.desk.createPortalTicket({
      organization: { id: "org-1", name: "Acme", billingType: "monthly_plan" },
      author: client, title: "Broken", description: "See photo", files,
    }));
    await result.followUp();
    expect(result.attachmentsFailed).toBe(false);
    expect(world.store.attachments).toEqual([
      expect.objectContaining({ ticketId: result.ticket.id, fileNames: ["IMG_1.HEIC"] }),
    ]);
    expect(world.triage.requests[0].attachmentNames).toEqual(["IMG_1.HEIC"]);
  });

  it("refuses a claim from another user, organization or Ticket, and a forged one", async () => {
    const world = setup();
    const claims = await upload(world, world.owner);
    const other = world.store.seedTicket({ organizationId: "org-1" });
    for (const owner of [
      { ...world.owner, userId: "user-2" },
      { ...world.owner, organizationId: "org-2" },
      { ...world.owner, ticketId: other.id },
      { ...world.owner, ticketId: null },
    ]) {
      expect(await world.uploads.claim(owner, claims)).toMatchObject({ status: "invalid" });
    }
    const forged = claims[0].slice(0, -2) + (claims[0].endsWith("AA") ? "BB" : "AA");
    for (const bad of [forged, "", "org-1/ticket/root/file.png", "kygr_upload_e30.abc"]) {
      expect(await world.uploads.claim(world.owner, [bad])).toMatchObject({ status: "invalid" });
    }
    expect(await world.uploads.claim(world.owner, claims)).toMatchObject({ status: "claimed" });
  });

  it("refuses an expired claim and a file that never arrived", async () => {
    const world = setup();
    const [slot] = await issue(world, world.owner);
    expect(await world.uploads.claim(world.owner, [slot.claim])).toMatchObject({ status: "invalid" });
    world.store.uploadStorage.browserUpload(slot.uploadUrl, 10);
    world.clock.set(new Date(world.clock.now().getTime() + 2 * HOUR).toISOString());
    expect(await world.uploads.claim(world.owner, [slot.claim])).toMatchObject({ status: "invalid" });
  });

  it("checks the real size and removes a file over the limit", async () => {
    const world = setup();
    const [slot] = await issue(world, world.owner, [{ name: "huge.mov", size: 10, type: "video/quicktime" }]);
    world.store.uploadStorage.browserUpload(slot.uploadUrl, maxTicketAttachmentBytes + 1);
    expect(await world.uploads.claim(world.owner, [slot.claim])).toEqual({
      status: "invalid", error: expect.stringContaining("huge.mov exceeds"),
    });
    expect(world.store.uploadStorage.objects.size).toBe(0);
  });

  it("enforces the file count when issuing and when claiming", async () => {
    const world = setup();
    const many = Array.from({ length: maxTicketAttachmentsPerSubmission + 1 }, (_, i) => ({ name: `f${i}`, size: 10, type: "" }));
    expect(await world.uploads.issue(world.owner, many)).toMatchObject({ status: "invalid" });
    expect(await world.uploads.issue(world.owner, [{ name: "big", size: maxTicketAttachmentBytes + 1, type: "" }]))
      .toMatchObject({ status: "invalid" });
    expect(await world.uploads.issue(world.owner, [{ name: "empty", size: 0, type: "" }])).toMatchObject({ status: "invalid" });

    const claims = [...(await upload(world, world.owner, many.slice(0, 5))), ...(await upload(world, world.owner))];
    expect(await world.uploads.claim(world.owner, claims)).toMatchObject({ status: "invalid" });
    expect(await world.uploads.claim(world.owner, claims.slice(0, 5), 1)).toMatchObject({ status: "invalid" });
    expect(await world.uploads.claim(world.owner, [claims[0], claims[0]])).toMatchObject({ status: "invalid" });
  });

  it("uses an upload once, even if its slot is filled again", async () => {
    const world = setup();
    const [slot] = await issue(world, world.owner);
    world.store.uploadStorage.browserUpload(slot.uploadUrl, 10);
    const files = await claim(world, world.owner, [slot.claim]);
    expect(await world.uploads.claim(world.owner, [slot.claim])).toMatchObject({ status: "invalid" });
    // Filled again before the first submit saved its row.
    world.store.uploadStorage.browserUpload(slot.uploadUrl, 15);
    const again = await claim(world, world.owner, [slot.claim]);
    const reply = { ticketId: world.ticket.id, author: client, body: "Hi", channel: "portal" as const };
    await world.desk.recordClientReply({ ...reply, files });
    expect(await world.uploads.claim(world.owner, [slot.claim])).toMatchObject({ status: "invalid" });

    world.store.uploadStorage.browserUpload(slot.uploadUrl, 20);
    expect(await world.uploads.claim(world.owner, [slot.claim])).toMatchObject({ status: "invalid" });

    // The upload ID is the row ID: only the first gets attached.
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await world.desk.recordClientReply({ ...reply, files: again }))
      .toMatchObject({ status: "posted", attachmentsFailed: true });
    expect(world.store.attachments).toHaveLength(1);
  });

  it("leaves no taken file behind when another file of the same submit is missing", async () => {
    const world = setup();
    const claims = await upload(world, world.owner);
    const [missing] = await issue(world, world.owner);
    expect(await world.uploads.claim(world.owner, [...claims, missing.claim])).toMatchObject({ status: "invalid" });
    expect(world.store.uploadStorage.objects.size).toBe(0);
  });

  it("sweeps a taken file that was never attached", async () => {
    const world = setup();
    await claim(world, world.owner, await upload(world, world.owner));
    world.clock.set(new Date(world.clock.now().getTime() + 4 * HOUR).toISOString());
    expect(await world.uploads.sweepAbandoned()).toBe(1);
  });

  it("keeps the reply when a staged file vanished before the move", async () => {
    const world = setup();
    const files = await claim(world, world.owner, await upload(world, world.owner));
    world.store.uploadStorage.objects.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await world.desk.recordClientReply({
      ticketId: world.ticket.id, author: client, body: "Hi", channel: "portal", files,
    });
    expect(result).toMatchObject({ status: "posted", attachmentsFailed: true });
    expect(world.store.attachments).toEqual([]);
  });

  it("sweeps only abandoned staged files", async () => {
    const world = setup();
    await upload(world, world.owner);
    world.store.uploadStorage.objects.set("staging/unrelated", 5);
    world.clock.set(new Date(world.clock.now().getTime() + 4 * HOUR).toISOString());
    const fresh = await upload(world, world.owner);
    expect(await world.uploads.sweepAbandoned()).toBe(1);
    expect(world.store.uploadStorage.objects.size).toBe(2);
    expect(await world.uploads.claim(world.owner, fresh)).toMatchObject({ status: "claimed" });
  });
});
