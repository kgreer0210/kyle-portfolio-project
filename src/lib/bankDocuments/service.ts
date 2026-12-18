/**
 * Bank documents and Upload links (docs/domain/bank-documents.md): Kyle
 * makes a one-use link for a client, the client sends one voided check or
 * direct deposit form, and Kyle keeps it two years past its Revocation
 * date. Routes are thin wrappers over this service; it depends only on the
 * ports below, so tests run it against in-memory fakes (`testing.ts`).
 *
 * Logs carry only an operation and `errorSummary`. Never log a link's
 * secret, a file's bytes, or a storage path.
 */
import {
  BANK_FILE_MIME_TYPES,
  MAX_BANK_DOCUMENT_BYTES,
  bankDocumentFileName,
  bankFileTypeFromMime,
  clientFirstName,
  deletionNeedsRetentionWarning,
  easternDate,
  hashUploadToken,
  isUploadTokenShape,
  keepUntil,
  newUploadToken,
  sniffBankFileType,
  uploadLinkExpiry,
  uploadLinkState,
  type BankFileType,
} from "@/lib/bankDocuments/rules";
import { errorSummary } from "@/lib/safeError";

/** How long Kyle's download link works. */
export const DOWNLOAD_URL_SECONDS = 60;

/** Supabase signed upload URLs work this long; an upload may finish within it. */
export const UPLOAD_SLOT_MS = 2 * 60 * 60 * 1000;

export interface BankOrganization {
  id: string;
  name: string;
  primaryContactName: string | null;
}

export interface UploadLinkRecord {
  id: string;
  organizationId: string;
  expiresAt: string;
  usedAt: string | null;
  cancelledAt: string | null;
  uploadStartedAt: string | null;
  /** The latest upload attempt's staging path. */
  uploadPath: string | null;
  /** The Bank document a used link received. */
  bankDocumentId: string | null;
}

export interface BankDocumentRecord {
  id: string;
  organizationId: string;
  storagePath: string;
  fileType: BankFileType;
  fileSize: number;
  uploadedAt: string;
  revocationDate: string | null;
  deletedAt: string | null;
  /** When Kyle's Relay alert went out (or wasn't due); null to retry. */
  alertedAt: string | null;
}

/** Database access. Each method is one transaction. */
export interface BankDocumentStore {
  getOrganization(id: string): Promise<BankOrganization | null>;
  /** Cancels the client's unused link; null for an unknown client. */
  createUploadLink(input: {
    organizationId: string;
    tokenHash: string;
    createdBy: string;
    now: string;
    expiresAt: string;
  }): Promise<{ linkId: string; replacedLinkIds: string[] } | null>;
  /** Cancels the client's unused link; returns what it cancelled. */
  cancelUploadLinks(organizationId: string, now: string): Promise<string[]>;
  findUploadLink(tokenHash: string): Promise<UploadLinkRecord | null>;
  /** The client's unused, uncancelled link (it may have expired). */
  findUnusedUploadLink(organizationId: string): Promise<UploadLinkRecord | null>;
  /** Records the attempt's path; false unless the link is open and unexpired. */
  startUpload(linkId: string, now: string, uploadPath: string): Promise<boolean>;
  /**
   * Records the document and closes the link once. Null if it can't finish:
   * cancelled, past its time, swept, or `uploadPath` is no longer the
   * link's latest attempt.
   */
  completeUpload(input: {
    linkId: string;
    uploadPath: string;
    storagePath: string;
    fileType: BankFileType;
    fileSize: number;
    now: string;
  }): Promise<{ documentId: string; created: boolean } | null>;
  listBankDocuments(organizationId: string): Promise<BankDocumentRecord[]>;
  getBankDocument(id: string): Promise<BankDocumentRecord | null>;
  /** False when the document is missing or deleted. */
  setRevocationDate(id: string, revocationDate: string | null): Promise<boolean>;
  /** False when the document is missing or already deleted. */
  markDeleted(id: string, now: string, deletedBy: string): Promise<boolean>;
  /**
   * Links no upload can finish on any more (used, cancelled or expired)
   * whose last slot was handed out before `startedBefore`, not yet swept.
   */
  listUploadsToSweep(input: { startedBefore: string; now: string }): Promise<
    Array<{ id: string; organizationId: string; used: boolean }>
  >;
  /**
   * Re-check a listed link under its lock and mark it swept, so no finish
   * can complete on it afterwards. Returns its state then, or null when it
   * no longer qualifies.
   */
  claimSweep(input: { linkId: string; startedBefore: string; now: string }): Promise<{
    used: boolean;
    documentPath: string | null;
  } | null>;
  /** Undo a claim whose file removal failed, so the next sweep retries. */
  releaseSweep(linkId: string): Promise<void>;
  /** Received documents whose Relay alert hasn't gone out. */
  listUnalertedDocuments(): Promise<Array<{ id: string; organizationId: string }>>;
  markAlerted(documentId: string, now: string): Promise<void>;
}

/** The private bank-documents bucket. */
export interface BankFileStorage {
  /** A single-use slot the browser uploads to directly (never overwrites). */
  createUploadSlot(path: string): Promise<{ token: string }>;
  /** Copy a file; a destination already there (an earlier try) is kept. */
  copy(from: string, to: string): Promise<void>;
  /** Remove every file under `folder`, except `keep`. */
  removeFolder(folder: string, keep?: string): Promise<void>;
  /** The file's bytes, or null when nothing is there. */
  read(path: string): Promise<Uint8Array | null>;
  /** Removing a missing file is not an error. */
  remove(path: string): Promise<void>;
  signedDownloadUrl(path: string, fileName: string, seconds: number): Promise<string>;
}

/** The desk's Relay alert outcomes; only "failed" is retried. */
export type BankAlertOutcome = "sent" | "failed" | "uncertain" | "not_due";

export interface BankDocumentAlerts {
  /** Never throws (the desk's Relay alert). */
  bankDocumentReceived(input: {
    bankDocumentId: string;
    organizationId: string;
    organizationName: string;
  }): Promise<BankAlertOutcome>;
}

export interface BankDocumentPorts {
  store: BankDocumentStore;
  files: BankFileStorage;
  alerts: BankDocumentAlerts;
  clock: { now(): Date };
  siteUrl: string;
}

export type OpenUploadLinkResult = { state: "open"; firstName: string | null } | { state: "closed" };

export type StartUploadResult =
  | { status: "ready"; path: string; uploadToken: string }
  | { status: "received" }
  | { status: "closed" }
  | { status: "invalid_file" };

export type FinishUploadResult =
  | { status: "received" }
  | { status: "closed" }
  | { status: "not_uploaded" }
  | { status: "invalid_file" };

export interface BankDocumentView {
  id: string;
  fileName: string;
  fileType: BankFileType;
  fileSize: number;
  uploadedAt: string;
  revocationDate: string | null;
  keepUntil: string | null;
  deletedAt: string | null;
  needsRetentionWarning: boolean;
}

/**
 * Where a link's checked files are kept, one per attempt. No upload slot
 * ever points here: attempts upload under `stagingFolder`, and only a
 * checked file is copied in, so an outstanding slot can't replace or
 * restore a document.
 */
export function keptFolder(link: { id: string; organizationId: string }): string {
  return `${link.organizationId}/${link.id}`;
}

/** The kept copy of one attempt: same name, outside staging. */
export function keptPath(link: { id: string; organizationId: string }, attempt: string): string {
  return `${keptFolder(link)}/${attempt.split("/").pop()}`;
}

/** Every upload attempt on a link gets its own path in here. */
export function stagingFolder(link: { id: string }): string {
  return `staging/${link.id}`;
}

export function createBankDocumentService(ports: BankDocumentPorts) {
  const { store, files, alerts, clock } = ports;
  const nowIso = () => clock.now().toISOString();

  async function findLink(token: string): Promise<UploadLinkRecord | null> {
    if (!isUploadTokenShape(token)) return null;
    return store.findUploadLink(hashUploadToken(token));
  }

  /** An unused link can finish while open, or within its upload's two hours. */
  function canFinish(link: UploadLinkRecord): boolean {
    if (link.usedAt || link.cancelledAt || !link.uploadStartedAt) return false;
    const now = clock.now().getTime();
    const deadline = Math.max(
      new Date(link.expiresAt).getTime(),
      new Date(link.uploadStartedAt).getTime() + UPLOAD_SLOT_MS,
    );
    return now <= deadline;
  }

  /** Remove everything a link that will never hold a document left behind. */
  async function removeUnfinished(organizationId: string, linkIds: string[]) {
    for (const id of linkIds) {
      await files.removeFolder(stagingFolder({ id }));
      await files.removeFolder(keptFolder({ id, organizationId }));
    }
  }

  /** Best-effort cleanup that must never stop what follows it. */
  async function tidy(operation: string, work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      console.error(`[bank-documents] ${operation} failed:`, errorSummary(error));
    }
  }

  /** Kyle's Relay alert for a document, recorded unless it failed. */
  async function alertOnce(documentId: string, organizationId: string) {
    let organizationName = "Client";
    try {
      organizationName = (await store.getOrganization(organizationId))?.name ?? organizationName;
    } catch (error) {
      console.error("[bank-documents] alert client lookup failed:", errorSummary(error));
    }
    const outcome = await alerts.bankDocumentReceived({
      bankDocumentId: documentId,
      organizationId,
      organizationName,
    });
    if (outcome !== "failed") {
      await tidy("alert record", () => store.markAlerted(documentId, nowIso()));
    }
  }

  /** Retry the alert for a document whose alert never went out. */
  async function alertIfOwed(documentId: string | null) {
    if (!documentId) return;
    const document = await store.getBankDocument(documentId);
    if (document && !document.alertedAt) await alertOnce(document.id, document.organizationId);
  }

  /**
   * Check the file the link's latest attempt received, copy it to the
   * document path, then record it once. Removal only ever targets that
   * attempt's own path, so a stale request can't remove a later file.
   */
  async function finish(link: UploadLinkRecord, token: string): Promise<FinishUploadResult> {
    const attempt = link.uploadPath;
    if (!attempt) return { status: "not_uploaded" };
    const bytes = await files.read(attempt);
    if (!bytes) return { status: "not_uploaded" };

    const fileType = sniffBankFileType(bytes);
    if (!fileType || bytes.length === 0 || bytes.length > MAX_BANK_DOCUMENT_BYTES) {
      // Not a PDF, JPG or PNG, whatever it claimed: never kept. The link
      // stays open for a real file.
      await files.remove(attempt);
      return { status: "invalid_file" };
    }

    // This attempt's own kept copy: a racing attempt can't overwrite it,
    // and the database records it only while it is the latest attempt.
    const kept = keptPath(link, attempt);
    await files.copy(attempt, kept);
    const completed = await store.completeUpload({
      linkId: link.id,
      uploadPath: attempt,
      storagePath: kept,
      fileType,
      fileSize: bytes.length,
      now: nowIso(),
    });
    if (!completed) {
      // A newer attempt, a cancel, or the sweep won: this copy is never used.
      await tidy("refused copy removal", () => files.remove(kept));
      const current = await findLink(token);
      if (current?.usedAt) return { status: "received" };
      return current && canFinish(current) ? { status: "not_uploaded" } : { status: "closed" };
    }
    if (completed.created) {
      await tidy("staging removal", () => files.remove(attempt));
      await alertOnce(completed.documentId, link.organizationId);
    } else {
      await alertIfOwed(completed.documentId);
    }
    return { status: "received" };
  }

  function view(document: BankDocumentRecord, organizationName: string): BankDocumentView {
    return {
      id: document.id,
      fileName: bankDocumentFileName({
        organizationName,
        uploadedOn: easternDate(new Date(document.uploadedAt)),
        fileType: document.fileType,
      }),
      fileType: document.fileType,
      fileSize: document.fileSize,
      uploadedAt: document.uploadedAt,
      revocationDate: document.revocationDate,
      keepUntil: keepUntil(document.revocationDate),
      deletedAt: document.deletedAt,
      needsRetentionWarning: deletionNeedsRetentionWarning(document, easternDate(clock.now())),
    };
  }

  return {
    /**
     * Make a client's Upload link, cancelling their unused one. The URL is
     * returned once: only a hash of its secret is stored. The secret rides
     * in the fragment, which browsers never send to the server.
     */
    async createUploadLink(input: {
      organizationId: string;
      adminId: string;
    }): Promise<
      { ok: true; url: string; expiresAt: string } | { ok: false; reason: "client_not_found" }
    > {
      const token = newUploadToken();
      const now = clock.now();
      const expiresAt = uploadLinkExpiry(now);
      const created = await store.createUploadLink({
        organizationId: input.organizationId,
        tokenHash: hashUploadToken(token),
        createdBy: input.adminId,
        now: now.toISOString(),
        expiresAt,
      });
      if (!created) return { ok: false, reason: "client_not_found" };
      await removeUnfinished(input.organizationId, created.replacedLinkIds);
      const url = `${ports.siteUrl.replace(/\/+$/, "")}/bank-upload#${token}`;
      return { ok: true, url, expiresAt };
    },

    async cancelUploadLink(organizationId: string): Promise<{ cancelled: boolean }> {
      const cancelled = await store.cancelUploadLinks(organizationId, nowIso());
      await removeUnfinished(organizationId, cancelled);
      return { cancelled: cancelled.length > 0 };
    },

    /** What the upload page shows. Every link that isn't open looks the same. */
    async openUploadLink(token: string): Promise<OpenUploadLinkResult> {
      const link = await findLink(token);
      if (!link || uploadLinkState(link, clock.now()) !== "open") return { state: "closed" };
      const organization = await store.getOrganization(link.organizationId);
      if (!organization) return { state: "closed" };
      return { state: "open", firstName: clientFirstName(organization.primaryContactName) };
    },

    /**
     * Hand the browser a single-use upload slot for one PDF, JPG or PNG up
     * to 10 MB. If a file already arrived on an earlier slot (the page
     * closed before finishing), finish that instead.
     */
    async startUpload(
      token: string,
      declared: { mimeType: unknown; size: unknown },
    ): Promise<StartUploadResult> {
      const link = await findLink(token);
      if (!link || uploadLinkState(link, clock.now()) !== "open") return { status: "closed" };

      if (link.uploadStartedAt) {
        const earlier = await finish(link, token);
        if (earlier.status === "received") return { status: "received" };
      }

      const size = declared.size;
      if (
        !bankFileTypeFromMime(declared.mimeType) ||
        typeof size !== "number" ||
        !Number.isInteger(size) ||
        size <= 0 ||
        size > MAX_BANK_DOCUMENT_BYTES
      ) {
        return { status: "invalid_file" };
      }

      const path = `${stagingFolder(link)}/${crypto.randomUUID()}`;
      if (!(await store.startUpload(link.id, nowIso(), path))) return { status: "closed" };
      const slot = await files.createUploadSlot(path);
      return { status: "ready", path, uploadToken: slot.token };
    },

    /** The browser's upload finished: check the file and record it. */
    async finishUpload(token: string): Promise<FinishUploadResult> {
      const link = await findLink(token);
      if (!link) return { status: "closed" };
      if (link.usedAt) {
        // The alert may have failed the first time.
        await alertIfOwed(link.bankDocumentId);
        return { status: "received" };
      }
      if (!canFinish(link)) {
        // A slot handed out before the link closed still accepts a file;
        // it can never become a Bank document, so it is never kept.
        if (link.uploadStartedAt) await removeUnfinished(link.organizationId, [link.id]);
        return { status: "closed" };
      }
      return finish(link, token);
    },

    /**
     * Once every slot a closed link handed out has run out (two hours), so
     * nothing more can land: remove its staging files, and for a link that
     * never received a document, anything at its document path. A received
     * Bank document's file is never touched. Run daily by cron.
     */
    async sweepUnfinishedUploads(): Promise<{ removed: number }> {
      const now = clock.now();
      const startedBefore = new Date(now.getTime() - UPLOAD_SLOT_MS).toISOString();
      const links = await store.listUploadsToSweep({ startedBefore, now: now.toISOString() });
      let removed = 0;
      for (const listed of links) {
        // Decided under the link's lock: a finish that committed after the
        // list was read is seen here, and none can commit after the claim.
        const claimed = await store.claimSweep({ linkId: listed.id, startedBefore, now: now.toISOString() });
        if (!claimed) continue;
        try {
          await files.removeFolder(stagingFolder(listed));
          await files.removeFolder(keptFolder(listed), claimed.documentPath ?? undefined);
          removed += 1;
        } catch (error) {
          console.error("[bank-documents] sweep removal failed:", errorSummary(error));
          await tidy("sweep release", () => store.releaseSweep(listed.id));
        }
      }
      for (const document of await store.listUnalertedDocuments()) {
        await alertOnce(document.id, document.organizationId);
      }
      return { removed };
    },

    /** A client's Bank documents, newest first, and their unused open link. */
    async listBankDocuments(organizationId: string): Promise<{
      documents: BankDocumentView[];
      openLink: { expiresAt: string } | null;
    }> {
      const [organization, documents, unused] = await Promise.all([
        store.getOrganization(organizationId),
        store.listBankDocuments(organizationId),
        store.findUnusedUploadLink(organizationId),
      ]);
      const name = organization?.name ?? "Client";
      const open = unused && uploadLinkState(unused, clock.now()) === "open" ? unused : null;
      return {
        documents: documents
          .slice()
          .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
          .map((document) => view(document, name)),
        openLink: open ? { expiresAt: open.expiresAt } : null,
      };
    },

    /** Record (or clear) a document's Revocation date (YYYY-MM-DD). */
    setRevocationDate(documentId: string, revocationDate: string | null): Promise<boolean> {
      return store.setRevocationDate(documentId, revocationDate);
    },

    /**
     * Delete the file for good, keeping the row as the retention record.
     * The file goes first, so a failed save can be retried.
     */
    async deleteBankDocument(
      documentId: string,
      adminId: string,
    ): Promise<{ status: "deleted" | "not_found" }> {
      const document = await store.getBankDocument(documentId);
      if (!document || document.deletedAt) return { status: "not_found" };
      await files.remove(document.storagePath);
      const marked = await store.markDeleted(documentId, nowIso(), adminId);
      return { status: marked ? "deleted" : "not_found" };
    },

    /** A 60-second download link named by the site, or null. */
    async downloadUrl(documentId: string): Promise<string | null> {
      const document = await store.getBankDocument(documentId);
      if (!document || document.deletedAt) return null;
      const organization = await store.getOrganization(document.organizationId);
      const { fileName } = view(document, organization?.name ?? "Client");
      return files.signedDownloadUrl(document.storagePath, fileName, DOWNLOAD_URL_SECONDS);
    },
  };
}

export type BankDocumentService = ReturnType<typeof createBankDocumentService>;

/** The content type a stored file is served with. */
export function bankFileMimeType(fileType: BankFileType): string {
  return BANK_FILE_MIME_TYPES[fileType];
}
