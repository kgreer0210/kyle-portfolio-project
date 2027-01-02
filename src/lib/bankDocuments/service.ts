/**
 * ACH authorizations, Bank documents and Upload links
 * (docs/domain/bank-documents.md): Kyle starts an ACH authorization for a
 * client's bank account and fills its two slots, the signed form (his own
 * upload) and the Bank document (the client's one-use link, or his own
 * upload). Both are kept two years past its Revocation date. Routes are thin wrappers over this service; it depends only on the
 * ports below, so tests run it against in-memory fakes (`testing.ts`).
 *
 * Logs carry only an operation and `errorSummary`. Never log a link's
 * secret, a file's bytes, or a storage path.
 */
import {
  BANK_FILE_KINDS,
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
  type BankFileKind,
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

export interface AchAuthorizationRecord {
  id: string;
  organizationId: string;
  createdAt: string;
  revocationDate: string | null;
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

/** One of Kyle's own uploads into a slot. */
export interface AdminUploadRecord {
  id: string;
  organizationId: string;
  uploadPath: string;
  /** The file it recorded, once it finished. */
  bankDocumentId: string | null;
}

export interface BankDocumentRecord {
  id: string;
  organizationId: string;
  /** Null only for a file deleted before ACH authorizations existed. */
  authorizationId: string | null;
  kind: BankFileKind;
  storagePath: string;
  fileType: BankFileType;
  fileSize: number;
  uploadedAt: string;
  deletedAt: string | null;
  /** When Kyle's Relay alert went out (or wasn't due); null to retry. */
  alertedAt: string | null;
}

/** Database access. Each method is one transaction. */
export interface BankDocumentStore {
  getOrganization(id: string): Promise<BankOrganization | null>;
  /** Null for an unknown client. */
  startAuthorization(input: {
    organizationId: string;
    createdBy: string;
    now: string;
  }): Promise<string | null>;
  /** Null when missing or removed, as everywhere below. */
  getAuthorization(id: string): Promise<AchAuthorizationRecord | null>;
  listAuthorizations(organizationId: string): Promise<AchAuthorizationRecord[]>;
  /** Every client's unrevoked ACH authorizations, with the kinds of file each holds. */
  listActiveAuthorizations(): Promise<
    Array<{
      id: string;
      organizationId: string;
      organizationName: string;
      createdAt: string;
      kept: BankFileKind[];
    }>
  >;
  /** False when the ACH authorization is missing or removed. */
  setRevocationDate(authorizationId: string, revocationDate: string | null): Promise<boolean>;
  /** Refused once it has held a file, even a deleted one. Cancels its unused link. */
  removeAuthorization(input: {
    authorizationId: string;
    removedBy: string;
    now: string;
  }): Promise<{ status: "removed" | "not_found" | "has_files"; cancelledLinkIds: string[] }>;
  /** Cancels the client's unused link, whichever ACH authorization it is on. */
  createUploadLink(input: {
    authorizationId: string;
    tokenHash: string;
    createdBy: string;
    now: string;
    expiresAt: string;
  }): Promise<{ status: "created" | "not_found" | "slot_filled"; replacedLinkIds: string[] }>;
  /** Cancels the ACH authorization's unused link; returns what it cancelled. */
  cancelUploadLinks(authorizationId: string, now: string): Promise<string[]>;
  findUploadLink(tokenHash: string): Promise<UploadLinkRecord | null>;
  /** The client's unused, uncancelled link (it may have expired). */
  findUnusedUploadLink(
    organizationId: string,
  ): Promise<{ authorizationId: string; expiresAt: string } | null>;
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
  /** Records that Kyle is uploading into an empty slot. */
  startAdminUpload(input: {
    id: string;
    authorizationId: string;
    kind: BankFileKind;
    uploadPath: string;
    createdBy: string;
    now: string;
  }): Promise<"started" | "not_found" | "slot_filled">;
  getAdminUpload(id: string): Promise<AdminUploadRecord | null>;
  /**
   * Records Kyle's file once ("recorded" again on a retry). A Bank document
   * cancels its ACH authorization's unused link.
   */
  completeAdminUpload(input: {
    uploadId: string;
    storagePath: string;
    fileType: BankFileType;
    fileSize: number;
    now: string;
  }): Promise<{ status: "recorded" | "slot_filled" | "closed"; cancelledLinkIds: string[] }>;
  listBankDocuments(organizationId: string): Promise<BankDocumentRecord[]>;
  getBankDocument(id: string): Promise<BankDocumentRecord | null>;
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
  /** Kyle's uploads whose slot ran out before `startedBefore`, not yet swept. */
  listAdminUploadsToSweep(startedBefore: string): Promise<Array<{ id: string; organizationId: string }>>;
  /** `claimSweep` for one of Kyle's uploads. */
  claimAdminUploadSweep(input: { uploadId: string; startedBefore: string; now: string }): Promise<{
    documentPath: string | null;
  } | null>;
  releaseAdminUploadSweep(uploadId: string): Promise<void>;
  /** Documents received since `uploadedAfter` whose Relay alert isn't recorded as gone out. */
  listUnalertedDocuments(uploadedAfter: string): Promise<Array<{ id: string; organizationId: string }>>;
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

/**
 * The desk's Relay alert outcomes; only "failed" stays unrecorded. The desk
 * sends each document's alert at most once and retries a failed one itself.
 */
export type BankAlertOutcome = "sent" | "failed" | "uncertain" | "not_due";

/** A day longer than the desk retries a failed alert, so its last outcome is still recorded. */
const ALERT_SWEEP_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;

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

export type StartAdminUploadResult =
  | { status: "ready"; uploadId: string; path: string; uploadToken: string }
  | { status: "not_found" }
  | { status: "slot_filled" }
  | { status: "invalid_file" };

export type FinishAdminUploadResult = {
  status: "received" | "not_uploaded" | "invalid_file" | "slot_filled" | "closed";
};

export interface BankDocumentView {
  id: string;
  kind: BankFileKind;
  fileName: string;
  fileType: BankFileType;
  fileSize: number;
  uploadedAt: string;
  deletedAt: string | null;
}

export interface AchAuthorizationView {
  id: string;
  startedAt: string;
  /** The file in each slot, or null while it is empty. */
  slots: Record<BankFileKind, BankDocumentView | null>;
  /** The empty slots. None means it is complete. */
  missing: BankFileKind[];
  deletedFiles: BankDocumentView[];
  openLink: { expiresAt: string } | null;
  /** Both files share one Revocation date and keep-until date. */
  revocationDate: string | null;
  keepUntil: string | null;
  needsRetentionWarning: boolean;
  /** True until it has held a file. */
  removable: boolean;
}

export interface IncompleteAuthorization {
  id: string;
  organizationId: string;
  organizationName: string;
  missing: BankFileKind[];
}

/** The kinds of file an ACH authorization still needs. */
function missingKinds(kept: BankFileKind[]): BankFileKind[] {
  return BANK_FILE_KINDS.filter((kind) => !kept.includes(kind));
}

function isAcceptableFile(declared: { mimeType: unknown; size: unknown }): boolean {
  const { mimeType, size } = declared;
  return (
    bankFileTypeFromMime(mimeType) !== null &&
    typeof size === "number" &&
    Number.isInteger(size) &&
    size > 0 &&
    size <= MAX_BANK_DOCUMENT_BYTES
  );
}

/**
 * Where the checked files of a link, or of one of Kyle's uploads, are
 * kept, one per attempt. No upload slot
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

/** Every upload attempt on a link, and each of Kyle's uploads, gets its own path in here. */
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
   * Read an uploaded file back and copy it to `kept` if it really is a PDF,
   * JPG or PNG. Anything else is removed, whatever it claimed.
   */
  async function checkAndKeep(
    attempt: string,
    kept: string,
  ): Promise<{ status: "kept"; fileType: BankFileType; fileSize: number } | { status: "not_uploaded" | "invalid_file" }> {
    const bytes = await files.read(attempt);
    if (!bytes) return { status: "not_uploaded" };
    const fileType = sniffBankFileType(bytes);
    if (!fileType || bytes.length === 0 || bytes.length > MAX_BANK_DOCUMENT_BYTES) {
      await files.remove(attempt);
      return { status: "invalid_file" };
    }
    await files.copy(attempt, kept);
    return { status: "kept", fileType, fileSize: bytes.length };
  }

  /**
   * Check the file the link's latest attempt received, copy it to the
   * document path, then record it once. Removal only ever targets that
   * attempt's own path, so a stale request can't remove a later file.
   */
  async function finish(link: UploadLinkRecord, token: string): Promise<FinishUploadResult> {
    const attempt = link.uploadPath;
    if (!attempt) return { status: "not_uploaded" };
    // This attempt's own kept copy: a racing attempt can't overwrite it,
    // and the database records it only while it is the latest attempt. An
    // invalid file leaves the link open for a real one.
    const kept = keptPath(link, attempt);
    const checked = await checkAndKeep(attempt, kept);
    if (checked.status !== "kept") return checked;
    const completed = await store.completeUpload({
      linkId: link.id,
      uploadPath: attempt,
      storagePath: kept,
      fileType: checked.fileType,
      fileSize: checked.fileSize,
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
      kind: document.kind,
      fileName: bankDocumentFileName({
        kind: document.kind,
        organizationName,
        uploadedOn: easternDate(new Date(document.uploadedAt)),
        fileType: document.fileType,
      }),
      fileType: document.fileType,
      fileSize: document.fileSize,
      uploadedAt: document.uploadedAt,
      deletedAt: document.deletedAt,
    };
  }

  function authorizationView(
    authorization: AchAuthorizationRecord,
    files: BankDocumentView[],
    openLink: { expiresAt: string } | null,
  ): AchAuthorizationView {
    const kept = files.filter((file) => !file.deletedAt);
    const inSlot = (kind: BankFileKind) => kept.find((file) => file.kind === kind) ?? null;
    return {
      id: authorization.id,
      startedAt: authorization.createdAt,
      slots: { signed_form: inSlot("signed_form"), bank_document: inSlot("bank_document") },
      missing: missingKinds(kept.map((file) => file.kind)),
      deletedFiles: files.filter((file) => file.deletedAt),
      openLink,
      revocationDate: authorization.revocationDate,
      keepUntil: keepUntil(authorization.revocationDate),
      needsRetentionWarning: deletionNeedsRetentionWarning(authorization, easternDate(clock.now())),
      removable: files.length === 0,
    };
  }

  /** Remove what claimed links or uploads left, undoing a claim that failed. */
  async function sweepFolders(
    listed: { id: string; organizationId: string },
    keep: string | null,
    release: () => Promise<void>,
  ): Promise<number> {
    try {
      await files.removeFolder(stagingFolder(listed));
      await files.removeFolder(keptFolder(listed), keep ?? undefined);
      return 1;
    } catch (error) {
      console.error("[bank-documents] sweep removal failed:", errorSummary(error));
      await tidy("sweep release", release);
      return 0;
    }
  }

  return {
    /** Start an ACH authorization for one of a client's bank accounts. */
    async startAuthorization(input: {
      organizationId: string;
      adminId: string;
    }): Promise<{ authorizationId: string } | null> {
      const authorizationId = await store.startAuthorization({
        organizationId: input.organizationId,
        createdBy: input.adminId,
        now: nowIso(),
      });
      return authorizationId ? { authorizationId } : null;
    },

    /** Remove an ACH authorization started by mistake, while it has never held a file. */
    async removeAuthorization(
      authorizationId: string,
      adminId: string,
    ): Promise<{ status: "removed" | "not_found" | "has_files" }> {
      const authorization = await store.getAuthorization(authorizationId);
      if (!authorization) return { status: "not_found" };
      const { status, cancelledLinkIds } = await store.removeAuthorization({
        authorizationId,
        removedBy: adminId,
        now: nowIso(),
      });
      await tidy("removed link cleanup", () =>
        removeUnfinished(authorization.organizationId, cancelledLinkIds),
      );
      return { status };
    },

    /**
     * Make an ACH authorization's Upload link, cancelling the client's unused one. The URL is
     * returned once: only a hash of its secret is stored. The secret rides
     * in the fragment, which browsers never send to the server.
     */
    async createUploadLink(input: {
      authorizationId: string;
      adminId: string;
    }): Promise<
      | { ok: true; url: string; expiresAt: string }
      | { ok: false; reason: "not_found" | "slot_filled" }
    > {
      const authorization = await store.getAuthorization(input.authorizationId);
      if (!authorization) return { ok: false, reason: "not_found" };
      const token = newUploadToken();
      const now = clock.now();
      const expiresAt = uploadLinkExpiry(now);
      const created = await store.createUploadLink({
        authorizationId: input.authorizationId,
        tokenHash: hashUploadToken(token),
        createdBy: input.adminId,
        now: now.toISOString(),
        expiresAt,
      });
      if (created.status !== "created") return { ok: false, reason: created.status };
      // The link exists now: a failed cleanup must not lose its URL. The
      // daily sweep retries it.
      await tidy("replaced link cleanup", () =>
        removeUnfinished(authorization.organizationId, created.replacedLinkIds),
      );
      const url = `${ports.siteUrl.replace(/\/+$/, "")}/bank-upload#${token}`;
      return { ok: true, url, expiresAt };
    },

    async cancelUploadLink(authorizationId: string): Promise<{ cancelled: boolean }> {
      const authorization = await store.getAuthorization(authorizationId);
      if (!authorization) return { cancelled: false };
      const cancelled = await store.cancelUploadLinks(authorizationId, nowIso());
      await tidy("cancelled link cleanup", () =>
        removeUnfinished(authorization.organizationId, cancelled),
      );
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

      if (!isAcceptableFile(declared)) return { status: "invalid_file" };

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
     * Hand Kyle's browser an upload slot for a file he adds to an ACH
     * authorization himself. Same checks, bucket and paths as a client's.
     */
    async startAdminUpload(
      input: { authorizationId: string; kind: BankFileKind; adminId: string },
      declared: { mimeType: unknown; size: unknown },
    ): Promise<StartAdminUploadResult> {
      if (!isAcceptableFile(declared)) return { status: "invalid_file" };
      const id = crypto.randomUUID();
      const path = `${stagingFolder({ id })}/${crypto.randomUUID()}`;
      const started = await store.startAdminUpload({
        id,
        authorizationId: input.authorizationId,
        kind: input.kind,
        uploadPath: path,
        createdBy: input.adminId,
        now: nowIso(),
      });
      if (started !== "started") return { status: started };
      const slot = await files.createUploadSlot(path);
      return { status: "ready", uploadId: id, path, uploadToken: slot.token };
    },

    /**
     * Kyle's upload finished: check the file and record it, without a Relay
     * alert. Safe to repeat.
     */
    async finishAdminUpload(uploadId: string): Promise<FinishAdminUploadResult> {
      const upload = await store.getAdminUpload(uploadId);
      if (!upload) return { status: "closed" };
      if (upload.bankDocumentId) return { status: "received" };
      const kept = keptPath(upload, upload.uploadPath);
      const checked = await checkAndKeep(upload.uploadPath, kept);
      if (checked.status !== "kept") return checked;
      const completed = await store.completeAdminUpload({
        uploadId,
        storagePath: kept,
        fileType: checked.fileType,
        fileSize: checked.fileSize,
        now: nowIso(),
      });
      await tidy("staging removal", () => files.remove(upload.uploadPath));
      if (completed.status !== "recorded") {
        await tidy("refused copy removal", () => files.remove(kept));
        return { status: completed.status };
      }
      await tidy("cancelled link cleanup", () =>
        removeUnfinished(upload.organizationId, completed.cancelledLinkIds),
      );
      return { status: "received" };
    },

    /**
     * Once every slot a closed link handed out has run out (two hours), so
     * nothing more can land: remove its staging files, and for a link that
     * never received a document, anything at its document path. The same
     * for Kyle's own uploads. A recorded file is never touched. Run daily by cron.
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
        removed += await sweepFolders(listed, claimed.documentPath, () => store.releaseSweep(listed.id));
      }
      for (const listed of await store.listAdminUploadsToSweep(startedBefore)) {
        const claimed = await store.claimAdminUploadSweep({
          uploadId: listed.id,
          startedBefore,
          now: now.toISOString(),
        });
        if (!claimed) continue;
        removed += await sweepFolders(listed, claimed.documentPath, () =>
          store.releaseAdminUploadSweep(listed.id),
        );
      }
      const uploadedAfter = new Date(now.getTime() - ALERT_SWEEP_WINDOW_MS).toISOString();
      for (const document of await store.listUnalertedDocuments(uploadedAfter)) {
        await alertOnce(document.id, document.organizationId);
      }
      return { removed };
    },

    /** A client's ACH authorizations, newest first, each with its files and open link. */
    async listAuthorizations(organizationId: string): Promise<AchAuthorizationView[]> {
      const [organization, authorizations, documents, unused] = await Promise.all([
        store.getOrganization(organizationId),
        store.listAuthorizations(organizationId),
        store.listBankDocuments(organizationId),
        store.findUnusedUploadLink(organizationId),
      ]);
      const name = organization?.name ?? "Client";
      const open =
        unused && clock.now().getTime() < new Date(unused.expiresAt).getTime() ? unused : null;
      return authorizations
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((authorization) =>
          authorizationView(
            authorization,
            documents
              .filter((document) => document.authorizationId === authorization.id)
              .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
              .map((document) => view(document, name)),
            open?.authorizationId === authorization.id ? { expiresAt: open.expiresAt } : null,
          ),
        );
    },

    /** Every client's active ACH authorizations still missing a file, oldest first. */
    async listIncompleteAuthorizations(): Promise<IncompleteAuthorization[]> {
      return (await store.listActiveAuthorizations())
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(({ id, organizationId, organizationName, kept }) => ({
          id,
          organizationId,
          organizationName,
          missing: missingKinds(kept),
        }))
        .filter((authorization) => authorization.missing.length > 0);
    },

    /** Record (or clear) an ACH authorization's Revocation date (YYYY-MM-DD). */
    setRevocationDate(authorizationId: string, revocationDate: string | null): Promise<boolean> {
      return store.setRevocationDate(authorizationId, revocationDate);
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
