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

type World = ReturnType<typeof setup>;

async function start(world: World, organizationId = "org-1") {
  const started = await world.service.startAuthorization({ organizationId, adminId: kyle });
  if (!started) throw new Error("expected an ACH authorization");
  return started.authorizationId;
}

/** A link on its own new ACH authorization, unless one is given. */
async function makeLink(world: World, organizationId = "org-1", authorizationId?: string) {
  const id = authorizationId ?? (await start(world, organizationId));
  const made = await world.service.createUploadLink({ authorizationId: id, adminId: kyle });
  if (!made.ok) throw new Error("expected a link");
  return { ...made, token: secretOf(made.url), authorizationId: id };
}

/** Every kept and deleted Bank document of a client, across ACH authorizations. */
async function documentsOf(world: World, organizationId: string) {
  return (await world.service.listAuthorizations(organizationId)).flatMap(({ slots, deletedFiles }) => [
    ...(slots.bank_document ? [slots.bank_document] : []),
    ...deletedFiles,
  ]);
}

async function openLinkOf(world: World, organizationId: string) {
  const open = (await world.service.listAuthorizations(organizationId)).flatMap(({ openLink }) => openLink ?? []);
  expect(open.length).toBeLessThanOrEqual(1);
  return open[0] ?? null;
}

async function only(world: World, organizationId = "org-1") {
  const authorizations = await world.service.listAuthorizations(organizationId);
  expect(authorizations).toHaveLength(1);
  return authorizations[0];
}

/** Kyle uploads a file himself. */
async function ownUpload(
  world: World,
  authorizationId: string,
  kind: "signed_form" | "bank_document",
  bytes = pdfBytes(100),
  mimeType = "application/pdf",
) {
  const started = await world.service.startAdminUpload(
    { authorizationId, kind, adminId: kyle },
    { mimeType, size: bytes.length },
  );
  if (started.status !== "ready") return started;
  world.files.put(started.path, bytes);
  return world.service.finishAdminUpload(started.uploadId);
}

async function upload(
  world: World,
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
    const made = await world.service.createUploadLink({
      authorizationId: await start(world),
      adminId: kyle,
    });

    expect(made).toEqual({
      ok: true,
      url: expect.stringMatching(/^https:\/\/kygr\.test\/bank-upload#[A-Za-z0-9_-]{43}$/),
      expiresAt: "2026-12-25T15:00:00.000Z",
    });
    // Only a hash is stored, never the secret.
    const token = made.ok ? secretOf(made.url) : "";
    expect(JSON.stringify(world.store.links)).not.toContain(token);
  });

  it("refuses an unknown ACH authorization", async () => {
    const world = setup();
    expect(await world.service.createUploadLink({ authorizationId: "nope", adminId: kyle })).toEqual({
      ok: false,
      reason: "not_found",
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
    expect(await openLinkOf(world, "org-1")).toEqual({
      expiresAt: second.expiresAt,
    });
  });

  it("still returns the new link when cleaning up the old one fails", async () => {
    const world = setup();
    const { token, authorizationId } = await makeLink(world);
    await world.service.startUpload(token, { mimeType: "application/pdf", size: 10 });
    world.files.failNextRemove();

    const second = await makeLink(world, "org-1", authorizationId);
    expect(await world.service.openUploadLink(second.token)).toMatchObject({ state: "open" });
  });

  it("stops working when Kyle cancels it", async () => {
    const world = setup();
    const { token, authorizationId } = await makeLink(world);

    expect(await world.service.cancelUploadLink(authorizationId)).toEqual({ cancelled: true });
    expect(await world.service.openUploadLink(token)).toEqual({ state: "closed" });
    expect(await world.service.startUpload(token, { mimeType: "application/pdf", size: 10 })).toEqual({
      status: "closed",
    });
    expect(await openLinkOf(world, "org-1")).toBeNull();
    expect(await world.service.cancelUploadLink(authorizationId)).toEqual({ cancelled: false });
  });

  it("stops working 7 days after it was made", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    world.clock.advanceDays(7);

    expect(await world.service.openUploadLink(token)).toEqual({ state: "closed" });
    expect(await world.service.startUpload(token, { mimeType: "image/png", size: 10 })).toEqual({
      status: "closed",
    });
    expect(await openLinkOf(world, "org-1")).toBeNull();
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

    const documents = await documentsOf(world, "org-1");
    expect(documents).toEqual([
      {
        id: expect.any(String),
        kind: "bank_document",
        fileName: "Acme – bank document – 2026-12-18.pdf",
        fileType: "pdf",
        fileSize: 2048,
        uploadedAt: "2026-12-18T15:00:00.000Z",
        deletedAt: null,
      },
    ]);
    expect(await openLinkOf(world, "org-1")).toBeNull();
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
    expect((await documentsOf(world, "org-1"))).toHaveLength(1);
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
    expect((await documentsOf(world, "org-1"))).toEqual([]);
    expect(world.alerts.sent).toEqual([]);

    // The client can try again with a real file.
    expect(await upload(world, token, pngBytes(500), "image/png")).toEqual({ status: "received" });
    expect((await documentsOf(world, "org-1"))[0]).toMatchObject({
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
    expect((await documentsOf(world, "org-1"))).toHaveLength(1);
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
    expect((await documentsOf(world, "org-1"))).toEqual([]);
  });
});

describe("Files that arrive after a link closed", () => {
  async function startedThenCancelled(world: World) {
    const { token, authorizationId } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    await world.service.cancelUploadLink(authorizationId);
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
    expect(world.files.paths()).toEqual([expect.stringMatching(/^org-2\/link-\d+\/[0-9a-f-]{36}$/)]);
    expect((await documentsOf(world, "org-2"))).toHaveLength(1);
    expect(await world.service.downloadUrl((await documentsOf(world, "org-2"))[0].id))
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
    expect(world.files.paths()).toEqual([expect.stringMatching(/^org-1\/link-\d+\/[0-9a-f-]{36}$/)]);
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
    expect(world.files.paths()).toEqual([expect.stringMatching(/^org-1\/link-\d+\/[0-9a-f-]{36}$/)]);
    expect((await documentsOf(world, "org-1"))).toHaveLength(1);
  });

  it("a deleted Bank document can't come back through an outstanding slot", async () => {
    const world = setup();
    const { token } = await makeLink(world);
    const started = await world.service.startUpload(token, { mimeType: "application/pdf", size: 100 });
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));
    await world.service.finishUpload(token);
    const [document] = (await documentsOf(world, "org-1"));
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
    const [document] = (await documentsOf(world, "org-1"));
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
    expect((await documentsOf(world, "org-1"))).toEqual([]);

    expect(await world.service.finishUpload(token)).toEqual({ status: "received" });
    const [document] = (await documentsOf(world, "org-1"));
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
  async function received(world: World) {
    const { token } = await makeLink(world);
    await upload(world, token, pdfBytes(100));
    return (await documentsOf(world, "org-1"))[0];
  }

  it("deletes the file but keeps a record of the document", async () => {
    const world = setup();
    const document = await received(world);

    expect(await world.service.deleteBankDocument(document.id, kyle)).toEqual({ status: "deleted" });

    expect(world.files.paths()).toEqual([]);
    expect((await documentsOf(world, "org-1"))).toEqual([
      expect.objectContaining({ id: document.id, deletedAt: "2026-12-18T15:00:00.000Z" }),
    ]);
    expect(await world.service.downloadUrl(document.id)).toBeNull();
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

describe("ACH authorizations", () => {
  it("is complete only once both files are there, whichever arrives first", async () => {
    for (const formFirst of [true, false]) {
      const world = setup();
      const { token, authorizationId } = await makeLink(world);
      expect(await only(world)).toMatchObject({
        id: authorizationId,
        missing: ["signed_form", "bank_document"],
        slots: { signed_form: null, bank_document: null },
      });

      const sendForm = () => ownUpload(world, authorizationId, "signed_form");
      const sendCheck = () => upload(world, token, pngBytes(50), "image/png");
      await (formFirst ? sendForm() : sendCheck());
      expect((await only(world)).missing).toEqual([formFirst ? "bank_document" : "signed_form"]);
      await (formFirst ? sendCheck() : sendForm());

      expect(await only(world)).toMatchObject({
        missing: [],
        slots: {
          signed_form: { fileName: "Acme – signed ACH authorization – 2026-12-18.pdf" },
          bank_document: { fileName: "Acme – bank document – 2026-12-18.png" },
        },
      });
    }
  });

  it("keeps a client's two banks apart", async () => {
    const world = setup();
    const bankA = await makeLink(world);
    await upload(world, bankA.token, pdfBytes(100));
    await ownUpload(world, bankA.authorizationId, "signed_form");
    world.clock.advanceDays(30);
    const bankB = await makeLink(world);
    await upload(world, bankB.token, pdfBytes(200));
    await world.service.setRevocationDate(bankA.authorizationId, "2027-01-10");

    const [newer, older] = await world.service.listAuthorizations("org-1");
    expect(newer).toMatchObject({
      id: bankB.authorizationId,
      missing: ["signed_form"],
      revocationDate: null,
      slots: { bank_document: { fileSize: 200 } },
    });
    expect(older).toMatchObject({
      id: bankA.authorizationId,
      missing: [],
      keepUntil: "2029-01-10",
      slots: { bank_document: { fileSize: 100 } },
    });
  });

  it("has one Revocation date, which Kyle can clear, with one keep-until date for both files", async () => {
    const world = setup();
    const id = await start(world);
    await ownUpload(world, id, "signed_form");
    expect(await only(world)).toMatchObject({ keepUntil: null, needsRetentionWarning: true });

    expect(await world.service.setRevocationDate(id, "2026-12-01")).toBe(true);
    expect(await only(world)).toMatchObject({
      revocationDate: "2026-12-01",
      keepUntil: "2028-12-01",
      needsRetentionWarning: true,
    });
    world.clock.advanceDays(2 * 365);
    expect(await only(world)).toMatchObject({ needsRetentionWarning: false });

    expect(await world.service.setRevocationDate(id, null)).toBe(true);
    expect(await only(world)).toMatchObject({ revocationDate: null, keepUntil: null });
    expect(await world.service.setRevocationDate("missing", "2026-12-01")).toBe(false);
  });

  it("goes back to missing a file when one is deleted, then takes the right one", async () => {
    const world = setup();
    const { token, authorizationId } = await makeLink(world);
    await upload(world, token, pdfBytes(100));
    const blurry = (await only(world)).slots.bank_document!;
    // A filled slot takes neither a link nor an upload.
    expect(await world.service.createUploadLink({ authorizationId, adminId: kyle })).toEqual({
      ok: false,
      reason: "slot_filled",
    });
    expect(await ownUpload(world, authorizationId, "bank_document")).toEqual({ status: "slot_filled" });

    await world.service.deleteBankDocument(blurry.id, kyle);
    expect(await only(world)).toMatchObject({
      missing: ["signed_form", "bank_document"],
      deletedFiles: [{ id: blurry.id }],
    });

    const again = await makeLink(world, "org-1", authorizationId);
    expect(await upload(world, again.token, pdfBytes(300))).toEqual({ status: "received" });
    expect(await only(world)).toMatchObject({
      missing: ["signed_form"],
      slots: { bank_document: { fileSize: 300 } },
      deletedFiles: [{ id: blurry.id }],
    });
  });

  it("can be removed until it has held a file, which also stops its link", async () => {
    const world = setup();
    const mistake = await makeLink(world);
    expect((await only(world)).removable).toBe(true);
    expect(await world.service.removeAuthorization(mistake.authorizationId, kyle)).toEqual({ status: "removed" });
    expect(await world.service.listAuthorizations("org-1")).toEqual([]);
    expect(await world.service.openUploadLink(mistake.token)).toEqual({ state: "closed" });
    expect(await world.service.setRevocationDate(mistake.authorizationId, "2026-12-01")).toBe(false);
    expect(await world.service.removeAuthorization(mistake.authorizationId, kyle)).toEqual({ status: "not_found" });

    const id = await start(world);
    await ownUpload(world, id, "signed_form");
    await world.service.deleteBankDocument((await only(world)).slots.signed_form!.id, kyle);
    expect((await only(world)).removable).toBe(false);
    expect(await world.service.removeAuthorization(id, kyle)).toEqual({ status: "has_files" });
  });

  it("isn't started for an unknown client", async () => {
    expect(await setup().service.startAuthorization({ organizationId: "nope", adminId: kyle })).toBeNull();
  });

  it("lists every client's active ones still missing a file, oldest first", async () => {
    const world = setup();
    const acme = await start(world);
    world.clock.advanceMinutes(1);
    const globex = await start(world, "org-2");
    await ownUpload(world, globex, "signed_form");
    world.clock.advanceMinutes(1);
    const revoked = await start(world);
    await world.service.setRevocationDate(revoked, "2026-12-01");
    await world.service.removeAuthorization(await start(world), kyle);
    const complete = await start(world);
    await ownUpload(world, complete, "signed_form");
    await ownUpload(world, complete, "bank_document");

    expect(await world.service.listIncompleteAuthorizations()).toEqual([
      { id: acme, organizationId: "org-1", organizationName: "Acme", missing: ["signed_form", "bank_document"] },
      { id: globex, organizationId: "org-2", organizationName: "Globex", missing: ["bank_document"] },
    ]);
  });
});

describe("Kyle's own uploads", () => {
  it("cancels the open link when he uploads the Bank document himself, without alerting him", async () => {
    const world = setup();
    const { token, authorizationId } = await makeLink(world);

    await ownUpload(world, authorizationId, "signed_form");
    expect(await world.service.openUploadLink(token)).toMatchObject({ state: "open" });

    expect(await ownUpload(world, authorizationId, "bank_document")).toEqual({ status: "received" });
    expect(await world.service.openUploadLink(token)).toEqual({ state: "closed" });
    await world.service.sweepUnfinishedUploads();
    expect(world.alerts.sent).toEqual([]);
  });

  it("refuses anything but a real PDF, JPG or PNG up to 10 MB and keeps none of it", async () => {
    const world = setup();
    const id = await start(world);
    const declare = (mimeType: string, size: number) =>
      world.service.startAdminUpload({ authorizationId: id, kind: "signed_form", adminId: kyle }, { mimeType, size });
    expect(await declare("image/heic", 10)).toEqual({ status: "invalid_file" });
    expect(await declare("application/pdf", 10 * 1024 * 1024 + 1)).toEqual({ status: "invalid_file" });

    const html = new TextEncoder().encode("<html></html>");
    expect(await ownUpload(world, id, "signed_form", html)).toEqual({ status: "invalid_file" });
    expect(world.files.paths()).toEqual([]);
    expect((await only(world)).removable).toBe(true);
  });

  it("answers a repeated finish without a second file", async () => {
    const world = setup();
    const id = await start(world);
    const started = await world.service.startAdminUpload(
      { authorizationId: id, kind: "signed_form", adminId: kyle },
      { mimeType: "application/pdf", size: 100 },
    );
    if (started.status !== "ready") throw new Error("expected a slot");
    expect(await world.service.finishAdminUpload(started.uploadId)).toEqual({ status: "not_uploaded" });
    world.files.put(started.path, pdfBytes(100));
    expect(await world.service.finishAdminUpload(started.uploadId)).toEqual({ status: "received" });
    expect(await world.service.finishAdminUpload(started.uploadId)).toEqual({ status: "received" });
    expect(world.files.paths()).toHaveLength(1);
    expect(await world.service.finishAdminUpload("missing")).toEqual({ status: "closed" });
  });

  it("keeps the client's file when it lands first, and drops Kyle's", async () => {
    const world = setup();
    const { token, authorizationId } = await makeLink(world);
    const started = await world.service.startAdminUpload(
      { authorizationId, kind: "bank_document", adminId: kyle },
      { mimeType: "application/pdf", size: 100 },
    );
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));
    await upload(world, token, pdfBytes(700));

    expect(await world.service.finishAdminUpload(started.uploadId)).toEqual({ status: "slot_filled" });
    expect((await only(world)).slots.bank_document).toMatchObject({ fileSize: 700 });
    expect(world.files.paths()).toHaveLength(1);
  });

  it("sweeps what an unfinished upload left after two hours, never a kept file", async () => {
    const world = setup();
    const id = await start(world);
    await ownUpload(world, id, "bank_document");
    const started = await world.service.startAdminUpload(
      { authorizationId: id, kind: "signed_form", adminId: kyle },
      { mimeType: "application/pdf", size: 100 },
    );
    if (started.status !== "ready") throw new Error("expected a slot");
    world.files.put(started.path, pdfBytes(100));

    await world.service.sweepUnfinishedUploads();
    expect(world.files.paths()).toHaveLength(2);
    world.clock.advanceMinutes(121);
    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 2 });
    expect(world.files.paths()).toHaveLength(1);
    const kept = (await only(world)).slots.bank_document!;
    expect(await world.service.downloadUrl(kept.id)).not.toBeNull();
    expect(await world.service.sweepUnfinishedUploads()).toEqual({ removed: 0 });
    expect(await world.service.finishAdminUpload(started.uploadId)).toEqual({ status: "not_uploaded" });
  });
});
