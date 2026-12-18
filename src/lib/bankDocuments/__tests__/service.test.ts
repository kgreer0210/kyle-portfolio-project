import { describe, expect, it } from "vitest";
import { createTestBankDocuments, pdfBytes, pngBytes } from "@/lib/bankDocuments/testing";

const kyle = "admin-1";

function setup() {
  const world = createTestBankDocuments();
  world.store.addOrganization({ id: "org-1", name: "Acme", primaryContactName: "Jane Doe" });
  world.store.addOrganization({ id: "org-2", name: "Globex", primaryContactName: null });
  return world;
}

/** The secret from an Upload link's fragment, as the page reads it. */
function secretOf(url: string): string {
  return new URL(url).hash.slice(1);
}

async function makeLink(world: ReturnType<typeof setup>, organizationId = "org-1") {
  const made = await world.service.createUploadLink({ organizationId, adminId: kyle });
  if (!made.ok) throw new Error("expected a link");
  return { ...made, token: secretOf(made.url) };
}

async function upload(
  world: ReturnType<typeof setup>,
  token: string,
  bytes: Uint8Array,
  mimeType = "application/pdf",
) {
  const started = await world.service.startUpload(token, { mimeType, size: bytes.length });
  if (started.status !== "ready") return started;
  world.files.put(started.path, bytes);
  return world.service.finishUpload(token);
}

describe("Upload links", () => {
  it("makes a link that carries its secret only in the fragment and expires in 7 days", async () => {
    const world = setup();
    const made = await world.service.createUploadLink({ organizationId: "org-1", adminId: kyle });

    expect(made).toEqual({
      ok: true,
      url: expect.stringMatching(/^https:\/\/kygr\.test\/bank-upload#[A-Za-z0-9_-]{43}$/),
      expiresAt: "2026-12-25T15:00:00.000Z",
    });
    // Only a hash is stored, never the secret.
    const token = made.ok ? secretOf(made.url) : "";
    expect(JSON.stringify(world.store.links)).not.toContain(token);
  });

  it("refuses an unknown client", async () => {
    const world = setup();
    expect(await world.service.createUploadLink({ organizationId: "nope", adminId: kyle })).toEqual({
      ok: false,
      reason: "client_not_found",
    });
  });

  it("greets the client by first name while the link is open", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    expect(await world.service.openUploadLink(token)).toEqual({ state: "open", firstName: "Jane" });

    const other = await makeLink(world, "org-2");
    expect(await world.service.openUploadLink(other.token)).toEqual({ state: "open", firstName: null });
  });

  it("keeps one open link per client: a new link stops the old one", async () => {
    const world = setup();
    const first = await makeLink(world);
    const second = await makeLink(world);

    expect(await world.service.openUploadLink(first.token)).toEqual({ state: "closed" });
    expect(await world.service.openUploadLink(second.token)).toEqual({ state: "open", firstName: "Jane" });
    expect((await world.service.listBankDocuments("org-1")).openLink).toEqual({
      expiresAt: second.expiresAt,
    });
  });

  it("stops working when Kyle cancels it", async () => {
    const world = setup();
    const { token } = await makeLink(world);

    expect(await world.service.cancelUploadLink("org-1")).toEqual({ cancelled: true });
    expect(await world.service.openUploadLink(token)).toEqual({ state: "closed" });
    expect(await world.service.startUpload(token, { mimeType: "application/pdf", size: 10 })).toEqual({
      status: "closed",
    });
    expect((await world.service.listBankDocuments("org-1")).openLink).toBeNull();
    expect(await world.service.cancelUploadLink("org-1")).toEqual({ cancelled: false });
  });

  it("stops working 7 days after it was made", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    world.clock.advanceDays(7);

    expect(await world.service.openUploadLink(token)).toEqual({ state: "closed" });
    expect(await world.service.startUpload(token, { mimeType: "image/png", size: 10 })).toEqual({
      status: "closed",
    });
    expect((await world.service.listBankDocuments("org-1")).openLink).toBeNull();
  });

  it("treats a secret it never made like any closed link", async () => {
    const world = setup();
    expect(await world.service.openUploadLink("x".repeat(43))).toEqual({ state: "closed" });
    expect(await world.service.openUploadLink("not a secret")).toEqual({ state: "closed" });
    expect(await world.service.finishUpload("x".repeat(43))).toEqual({ status: "closed" });
  });
});

describe("Sending a Bank document", () => {
  it("records one Bank document, closes the link, and sends Kyle one Relay alert", async () => {
    const world = setup();
    const { token } = await makeLink(world);

    expect(await upload(world, token, pdfBytes(2048))).toEqual({ status: "received" });

    const { documents, openLink } = await world.service.listBankDocuments("org-1");
    expect(documents).toEqual([
      {
        id: expect.any(String),
        fileName: "Acme – bank document – 2026-12-18.pdf",
        fileType: "pdf",
        fileSize: 2048,
        uploadedAt: "2026-12-18T15:00:00.000Z",
        revocationDate: null,
        keepUntil: null,
        deletedAt: null,
        needsRetentionWarning: true,
      },
    ]);
    expect(openLink).toBeNull();
    expect(world.alerts.sent).toEqual([
      { bankDocumentId: documents[0].id, organizationId: "org-1", organizationName: "Acme" },
    ]);
    expect(await world.service.openUploadLink(token)).toEqual({ state: "closed" });
  });

  it("answers a repeated finish without a second document or alert", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    await upload(world, token, pdfBytes(100));

    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
    expect((await world.service.listBankDocuments("org-1")).documents).toHaveLength(1);
    expect(world.alerts.sent).toHaveLength(1);
  });

  it("refuses a declared type other than PDF, JPG or PNG, or a file over 10 MB, before any upload", async () => {
    const world = setup();
    const { token } = await makeLink(world);

    expect(await world.service.startUpload(token, { mimeType: "image/heic", size: 100 })).toEqual({
      status: "invalid_file",
    });
    expect(
      await world.service.startUpload(token, { mimeType: "application/pdf", size: 10 * 1024 * 1024 + 1 }),
    ).toEqual({ status: "invalid_file" });
    expect(await world.service.startUpload(token, { mimeType: "application/pdf", size: 0 })).toEqual({
      status: "invalid_file",
    });
    expect(await world.service.openUploadLink(token)).toEqual({ state: "open", firstName: "Jane" });
  });

  it("throws away a file that isn't really a PDF, JPG or PNG and leaves the link open", async () => {
    const world = setup();
    const { token } = await makeLink(world);

    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    expect(await upload(world, token, html, "application/pdf")).toEqual({ status: "invalid_file" });
    expect(world.files.paths()).toEqual([]);
    expect((await world.service.listBankDocuments("org-1")).documents).toEqual([]);
    expect(world.alerts.sent).toEqual([]);

    // The client can try again with a real file.
    expect(await upload(world, token, pngBytes(500), "image/png")).toEqual({ status: "received" });
    expect((await world.service.listBankDocuments("org-1")).documents[0]).toMatchObject({
      fileType: "png",
      fileName: "Acme – bank document – 2026-12-18.png",
    });
  });

  it("says nothing arrived when finish comes before the file", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });

    expect(await world.service.finishUpload(token)).toEqual({ status: "not_uploaded" });
    expect(await world.service.openUploadLink(token)).toEqual({ state: "open", firstName: "Jane" });
  });

  it("finishes a file that arrived when the client comes back after a lost finish", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));
    // The page closed before it called finish; the client opens the link again.

    expect(await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 })).toEqual({
      status: "received",
    });
    expect((await world.service.listBankDocuments("org-1")).documents).toHaveLength(1);
    expect(world.alerts.sent).toHaveLength(1);
  });

  it("lets an upload started before expiry finish within its two hours", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    world.clock.advanceMinutes(7 * 24 * 60 - 10);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));
    world.clock.advanceMinutes(30);

    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
  });

  it("removes a cancelled link's unfinished file", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));

    await makeLink(world);

    expect(world.files.paths()).toEqual([]);
    expect(await world.service.finishUpload(token)).toEqual({ status: "closed" });
    expect((await world.service.listBankDocuments("org-1")).documents).toEqual([]);
  });
});

describe("Files that arrive after a link closed", () => {
  async function startedThenCancelled(world: ReturnType<typeof setup>) {
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    await world.service.cancelUploadLink("org-1");
    // The signed slot still works for two hours: the file lands anyway.
    world.files.put(started.path, pdfBytes(100));
    return { token, path: started.path };
  }

  it("removes it when the page finishes on the cancelled link", async () => {
    const world = setup();
    const { token } = await startedThenCancelled(world);

    expect(await world.service.finishUpload(token)).toEqual({ status: "closed" });
    expect(world.files.paths()).toEqual([]);
    expect(world.alerts.sent).toEqual([]);
  });

  it("removes it in the daily sweep once every slot the link handed out has run out", async () => {
    const world = setup();
    await startedThenCancelled(world);

    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 0 });
    expect(world.files.paths()).toHaveLength(1);

    world.clock.advanceMinutes(121);
    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 1 });
    expect(world.files.paths()).toEqual([]);
    // Each link is swept once.
    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 0 });
  });

  it("sweeps an expired link's unfinished file but never a received Bank document", async () => {
    const world = setup();
    const received = await makeLink(world, "org-2");
    await upload(world, received.token, pdfBytes(100));
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));

    world.clock.advanceDays(8);
    // Both links are swept; only the received document's kept file stays.
    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 2 });
    expect(world.files.paths()).toEqual([expect.stringMatching(/^org-2\/link-1\/[0-9a-f-]{36}$/)]);
    expect((await world.service.listBankDocuments("org-2")).documents).toHaveLength(1);
    expect(await world.service.downloadUrl((await world.service.listBankDocuments("org-2")).documents[0].id))
      .not.toBeNull();
  });
});

describe("Upload attempts never touch a kept Bank document", () => {
  it("gives each attempt its own path, and keeps the received file where no upload slot points", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const first = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    const second = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (first.status !== "ready" || second.status !== "ready") throw new Error("expected slots");
    expect(first.path).not.toBe(second.path);

    world.files.put(second.path, pdfBytes(100));
    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
    // The kept file is a copy outside the upload slots' paths.
    expect(world.files.paths()).toEqual([expect.stringMatching(/^org-1\/link-1\/[0-9a-f-]{36}$/)]);
  });

  it("a file sent on an earlier slot after a retry is swept, never recorded", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const first = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    const second = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (first.status !== "ready" || second.status !== "ready") throw new Error("expected slots");
    world.files.put(second.path, pdfBytes(100));
    await world.service.finishUpload(token);
    world.files.put(first.path, pdfBytes(200));

    world.clock.advanceMinutes(121);
    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 1 });
    expect(world.files.paths()).toEqual([expect.stringMatching(/^org-1\/link-1\/[0-9a-f-]{36}$/)]);
    expect((await world.service.listBankDocuments("org-1")).documents).toHaveLength(1);
  });

  it("a deleted Bank document can't come back through an outstanding slot", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));
    await world.service.finishUpload(token);
    const [document] = (await world.service.listBankDocuments("org-1")).documents;
    await world.service.deleteBankDocument(document.id, kyle);

    // The slot still works for its two hours and a file lands again.
    world.files.put(started.path, pdfBytes(100));
    expect(await world.service.downloadUrl(document.id)).toBeNull();
    world.clock.advanceMinutes(121);
    await world.service.sweepUnfinishedUploads();
    expect(world.files.paths()).toEqual([]);
  });
});

describe("Races and partial failures", () => {
  it("a sweep working from a stale list never removes a document that was received meanwhile", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    await upload(world, token, pdfBytes(100));
    const [document] = (await world.service.listBankDocuments("org-1")).documents;
    world.clock.advanceDays(8);
    // The sweep listed the link before its finish committed.
    const link = world.store.links[0];
    world.store.listUploadsToSweep = async () => [{ id: link.id, organizationId: "org-1", used: false }];

    await world.service.sweepUnfinishedUploads();

    expect(await world.service.downloadUrl(document.id)).not.toBeNull();
    expect(world.files.paths()).toHaveLength(1);
  });

  it("records only the latest attempt, with its own bytes", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const first = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (first.status !== "ready") throw new Error("expected a slot");
    const staleLink = { ...world.store.links[0] };
    const second = await world.service.startUpload(token, { mimeType: "image/png", size: 300 });
    if (second.status !== "ready") throw new Error("expected a slot");
    // Both files land: the first on its older slot.
    world.files.put(first.path, pdfBytes(100));
    world.files.put(second.path, pngBytes(300));

    // A finish that read the link before the second attempt started.
    const realFind = world.store.findUploadLink;
    world.store.findUploadLink = async () => staleLink;
    expect(await world.service.finishUpload(token)).toEqual({ status: "not_uploaded" });
    world.store.findUploadLink = realFind;
    expect((await world.service.listBankDocuments("org-1")).documents).toEqual([]);

    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
    const [document] = (await world.service.listBankDocuments("org-1")).documents;
    expect(document).toMatchObject({ fileType: "png", fileSize: 300 });
    const kept = world.store.documents[0].storagePath;
    expect(world.files.bytes(kept)).toEqual(pngBytes(300));
    // The refused attempt left no copy behind.
    expect(world.files.paths().filter((path) => !path.startsWith("staging/"))).toEqual([kept]);
  });

  it("still alerts Kyle when cleanup after recording fails", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));
    world.files.failNextRemove();

    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
    expect(world.alerts.sent).toHaveLength(1);
  });

  it("retries a failed alert on the next finish, then in the daily sweep, and only once it went out stops", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    world.alerts.failNext(2);

    expect(await upload(world, token, pdfBytes(100))).toEqual({ status: "received" });
    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
    expect(world.alerts.sent).toHaveLength(2);

    await world.service.sweepUnfinishedUploads();
    expect(world.alerts.sent).toHaveLength(3);
    await world.service.finishUpload(token);
    await world.service.sweepUnfinishedUploads();
    expect(world.alerts.sent).toHaveLength(3);
  });
});

describe("Keeping and deleting Bank documents", () => {
  async function received(world: ReturnType<typeof setup>) {
    const { token } = await makeLink(world);
    await upload(world, token, pdfBytes(100));
    return (await world.service.listBankDocuments("org-1")).documents[0];
  }

  it("shows the keep-until date two years past the Revocation date Kyle records", async () => {
    const world = setup();
    const document = await received(world);

    expect(await world.service.setRevocationDate(document.id, "2026-12-01")).toBe(true);
    expect((await world.service.listBankDocuments("org-1")).documents[0]).toMatchObject({
      revocationDate: "2026-12-01",
      keepUntil: "2028-12-01",
      needsRetentionWarning: true,
    });

    world.clock.advanceDays(2 * 365);
    expect((await world.service.listBankDocuments("org-1")).documents[0]).toMatchObject({
      needsRetentionWarning: false,
    });

    // Kyle can clear a mistaken date.
    expect(await world.service.setRevocationDate(document.id, null)).toBe(true);
    expect((await world.service.listBankDocuments("org-1")).documents[0]).toMatchObject({
      revocationDate: null,
      keepUntil: null,
    });
  });

  it("deletes the file but keeps a record of the document", async () => {
    const world = setup();
    const document = await received(world);

    expect(await world.service.deleteBankDocument(document.id, kyle)).toEqual({ status: "deleted" });

    expect(world.files.paths()).toEqual([]);
    expect((await world.service.listBankDocuments("org-1")).documents).toEqual([
      expect.objectContaining({ id: document.id, deletedAt: "2026-12-18T15:00:00.000Z" }),
    ]);
    expect(await world.service.downloadUrl(document.id)).toBeNull();
    expect(await world.service.setRevocationDate(document.id, "2026-12-01")).toBe(false);
    expect(await world.service.deleteBankDocument(document.id, kyle)).toEqual({ status: "not_found" });
  });

  it("gives Kyle a short-lived download named by the site", async () => {
    const world = setup();
    const document = await received(world);

    expect(await world.service.downloadUrl(document.id)).toMatch(
      /^signed:org-1\/link-\d+\/[0-9a-f-]{36}\?download=Acme – bank document – 2026-12-18\.pdf&seconds=60$/,
    );
    expect(await world.service.downloadUrl("missing")).toBeNull();
  });
});
