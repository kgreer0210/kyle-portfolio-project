/**
 * Bank documents and Upload links (docs/domain/bank-documents.md): Kyle
 * makes a one-use link for a client, the client sends one voided check or
 * direct deposit form, and Kyle keeps it two years past its Revocation
 * date. Routes are thin wrappers over this service; it depends only on the
 * ports below, so tests run it against in-memory fakes (`testing.ts`).
 *
 * Nothing here logs. Never log a link's secret, a file's bytes, or a
 * storage path's organization.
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
  /** Records the document and closes the link once; null if it can't finish. */
  completeUpload(input: {
    linkId: string;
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
  markSwept(linkId: string, now: string): Promise<void>;
}

/** The private bank-documents bucket. */
export interface BankFileStorage {
  /** A single-use slot the browser uploads to directly (never overwrites). */
  createUploadSlot(path: string): Promise<{ token: string }>;
  /** Copy a file; a destination already there (an earlier try) is kept. */
  copy(from: string, to: string): Promise<void>;
  /** Remove every file under `folder`. */
  removeFolder(folder: string): Promise<void>;
  /** The file's bytes, or null when nothing is there. */
  read(path: string): Promise<Uint8Array | null>;
  /** Removing a missing file is not an error. */
  remove(path: string): Promise<void>;
  signedDownloadUrl(path: string, fileName: string, seconds: number): Promise<string>;
}

export interface BankDocumentAlerts {
  /** Never throws (the desk's Relay alert). */
  bankDocumentReceived(input: {
    bankDocumentId: string;
    organizationId: string;
    organizationName: string;
  }): Promise<unknown>;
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
 * Where a link's received Bank document is kept. No upload slot ever
 * points here: attempts upload under `stagingFolder`, and only a checked
 * file is copied in, so an outstanding slot can't replace or restore it.
 */
export function documentPath(link: { id: string; organizationId: string }): string {
  return `${link.organizationId}/${link.id}`;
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
      await files.remove(documentPath({ id, organizationId }));
    }
  }

  /**
   * Check the file the link's latest attempt received, copy it to the
   * document path, then record it once. Removal only ever targets that
   * attempt's own path, so a stale request can't remove a later file.
   */
  async function finish(link: UploadLinkRecord): Promise<FinishUploadResult> {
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

    const kept = documentPath(link);
    await files.copy(attempt, kept);
    const completed = await store.completeUpload({
      linkId: link.id,
      storagePath: kept,
      fileType,
      fileSize: bytes.length,
      now: nowIso(),
    });
    if (!completed) {
      // Cancelled meanwhile: no document will ever use the copy.
      await removeUnfinished(link.organizationId, [link.id]);
      return { status: "closed" };
    }
    await files.remove(attempt);
    if (completed.created) {
      const organization = await store.getOrganization(link.organizationId);
      await alerts.bankDocumentReceived({
        bankDocumentId: completed.documentId,
        organizationId: link.organizationId,
        organizationName: organization?.name ?? "Client",
      });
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
        const earlier = await finish(link);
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
      if (link.usedAt) return { status: "received" };
      if (!canFinish(link)) {
        // A slot handed out before the link closed still accepts a file;
        // it can never become a Bank document, so it is never kept.
        if (link.uploadStartedAt) await removeUnfinished(link.organizationId, [link.id]);
        return { status: "closed" };
      }
      return finish(link);
    },

    /**
     * Once every slot a closed link handed out has run out (two hours), so
     * nothing more can land: remove its staging files, and for a link that
     * never received a document, anything at its document path. A received
     * Bank document's file is never touched. Run daily by cron.
     */
    async sweepUnfinishedUploads(): Promise<{ removed: number }> {
      const now = clock.now();
      const links = await store.listUploadsToSweep({
        startedBefore: new Date(now.getTime() - UPLOAD_SLOT_MS).toISOString(),
        now: now.toISOString(),
      });
      for (const link of links) {
        if (link.used) await files.removeFolder(stagingFolder(link));
        else await removeUnfinished(link.organizationId, [link.id]);
        await store.markSwept(link.id, now.toISOString());
      }
      return { removed: links.length };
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
