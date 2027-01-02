/**
 * In-memory fakes for the Bank document service's ports. Tests seed a
 * client, act through the service, and assert on what the service returns
 * and what the fakes hold (files, alerts), never on which port was called.
 * The fake store keeps the database functions' rules
 * (20261218120000_bank_documents.sql, 20261220200000_ach_authorizations.sql), which the SQL tests pin.
 */
import {
  createBankDocumentService,
  UPLOAD_SLOT_MS,
  type AchAuthorizationRecord,
  type AdminUploadRecord,
  type BankDocumentAlerts,
  type BankDocumentRecord,
  type BankDocumentStore,
  type BankFileStorage,
  type BankOrganization,
  type UploadLinkRecord,
} from "@/lib/bankDocuments/service";

import type { BankFileKind } from "@/lib/bankDocuments/fileTypes";

export const testSiteUrl = "https://kygr.test";

export function createInMemoryBankDocumentStore() {
  const organizations = new Map<string, BankOrganization>();
  const authorizations: Array<AchAuthorizationRecord & { removedAt?: string }> = [];
  const adminUploads: Array<
    AdminUploadRecord & { authorizationId: string; kind: BankFileKind; startedAt: string; sweptAt?: string }
  > = [];
  const links: Array<
    UploadLinkRecord & { authorizationId: string; tokenHash: string; sweptAt?: string }
  > = [];
  const documents: BankDocumentRecord[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${(seq += 1)}`;
  const unused = (link: UploadLinkRecord) => !link.usedAt && !link.cancelledAt;

  const findAuthorization = (id: string) =>
    authorizations.find((candidate) => candidate.id === id && !candidate.removedAt);
  const slotFilled = (authorizationId: string, kind: BankFileKind) =>
    documents.some(
      (document) =>
        document.authorizationId === authorizationId && document.kind === kind && !document.deletedAt,
    );

  function cancelUnused(matches: (link: (typeof links)[number]) => boolean, now: string): string[] {
    const cancelled = links.filter((link) => unused(link) && matches(link));
    for (const link of cancelled) link.cancelledAt = now;
    return cancelled.map((link) => link.id);
  }

  const store: BankDocumentStore & {
    organizations: typeof organizations;
    links: typeof links;
    documents: typeof documents;
    addOrganization(organization: BankOrganization): void;
  } = {
    organizations,
    links,
    documents,
    addOrganization(organization) {
      organizations.set(organization.id, organization);
    },
    async getOrganization(id) {
      return organizations.get(id) ?? null;
    },
    async startAuthorization(input) {
      if (!organizations.has(input.organizationId)) return null;
      const id = nextId("auth");
      authorizations.push({
        id,
        organizationId: input.organizationId,
        createdAt: input.now,
        revocationDate: null,
      });
      return id;
    },
    async getAuthorization(id) {
      const authorization = findAuthorization(id);
      return authorization ? { ...authorization } : null;
    },
    async listAuthorizations(organizationId) {
      return authorizations
        .filter((authorization) => authorization.organizationId === organizationId && !authorization.removedAt)
        .map((authorization) => ({ ...authorization }));
    },
    async listActiveAuthorizations() {
      return authorizations
        .filter((authorization) => !authorization.removedAt && !authorization.revocationDate)
        .map(({ id, organizationId, createdAt }) => ({
          id,
          organizationId,
          organizationName: organizations.get(organizationId)?.name ?? "Client",
          createdAt,
          kept: documents
            .filter((document) => document.authorizationId === id && !document.deletedAt)
            .map((document) => document.kind),
        }));
    },
    async setRevocationDate(authorizationId, revocationDate) {
      const authorization = findAuthorization(authorizationId);
      if (!authorization) return false;
      authorization.revocationDate = revocationDate;
      return true;
    },
    async removeAuthorization({ authorizationId, now }) {
      const authorization = findAuthorization(authorizationId);
      if (!authorization) return { status: "not_found", cancelledLinkIds: [] };
      if (documents.some((document) => document.authorizationId === authorizationId)) {
        return { status: "has_files", cancelledLinkIds: [] };
      }
      authorization.removedAt = now;
      return {
        status: "removed",
        cancelledLinkIds: cancelUnused((link) => link.authorizationId === authorizationId, now),
      };
    },
    async createUploadLink(input) {
      const authorization = findAuthorization(input.authorizationId);
      if (!authorization) return { status: "not_found", replacedLinkIds: [] };
      if (slotFilled(authorization.id, "bank_document")) {
        return { status: "slot_filled", replacedLinkIds: [] };
      }
      const { organizationId } = authorization;
      const replacedLinkIds = cancelUnused((link) => link.organizationId === organizationId, input.now);
      links.push({
        id: nextId("link"),
        organizationId,
        authorizationId: authorization.id,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        usedAt: null,
        cancelledAt: null,
        uploadStartedAt: null,
        uploadPath: null,
        bankDocumentId: null,
      });
      return { status: "created", replacedLinkIds };
    },
    async cancelUploadLinks(authorizationId, now) {
      return cancelUnused((link) => link.authorizationId === authorizationId, now);
    },
    async startAdminUpload(input) {
      const authorization = findAuthorization(input.authorizationId);
      if (!authorization) return "not_found";
      if (slotFilled(authorization.id, input.kind)) return "slot_filled";
      adminUploads.push({
        id: input.id,
        organizationId: authorization.organizationId,
        authorizationId: authorization.id,
        kind: input.kind,
        startedAt: input.now,
        uploadPath: input.uploadPath,
        bankDocumentId: null,
      });
      return "started";
    },
    async getAdminUpload(id) {
      const upload = adminUploads.find((candidate) => candidate.id === id);
      return upload ? { ...upload } : null;
    },
    async completeAdminUpload(input) {
      const upload = adminUploads.find((candidate) => candidate.id === input.uploadId);
      if (upload?.bankDocumentId) return { status: "recorded", cancelledLinkIds: [] };
      if (
        !upload ||
        upload.sweptAt ||
        !findAuthorization(upload.authorizationId) ||
        new Date(input.now).getTime() > new Date(upload.startedAt).getTime() + UPLOAD_SLOT_MS
      ) {
        return { status: "closed", cancelledLinkIds: [] };
      }
      if (slotFilled(upload.authorizationId, upload.kind)) {
        return { status: "slot_filled", cancelledLinkIds: [] };
      }
      const id = nextId("doc");
      documents.push({
        id,
        organizationId: upload.organizationId,
        authorizationId: upload.authorizationId,
        kind: upload.kind,
        storagePath: input.storagePath,
        fileType: input.fileType,
        fileSize: input.fileSize,
        uploadedAt: input.now,
        deletedAt: null,
        alertedAt: input.now,
      });
      upload.bankDocumentId = id;
      return {
        status: "recorded",
        cancelledLinkIds:
          upload.kind === "bank_document"
            ? cancelUnused((link) => link.authorizationId === upload.authorizationId, input.now)
            : [],
      };
    },
    async listAdminUploadsToSweep(startedBefore) {
      return adminUploads
        .filter((upload) => !upload.sweptAt && upload.startedAt < startedBefore)
        .map(({ id, organizationId }) => ({ id, organizationId }));
    },
    async claimAdminUploadSweep({ uploadId, startedBefore, now }) {
      const upload = adminUploads.find((candidate) => candidate.id === uploadId);
      if (!upload || upload.sweptAt || upload.startedAt >= startedBefore) return null;
      upload.sweptAt = now;
      const document = documents.find((candidate) => candidate.id === upload.bankDocumentId);
      return { documentPath: document?.storagePath ?? null };
    },
    async releaseAdminUploadSweep(uploadId) {
      const upload = adminUploads.find((candidate) => candidate.id === uploadId);
      if (upload) delete upload.sweptAt;
    },
    async findUploadLink(tokenHash) {
      const link = links.find((candidate) => candidate.tokenHash === tokenHash);
      return link ? { ...link } : null;
    },
    async findUnusedUploadLink(organizationId) {
      const link = links.find((candidate) => candidate.organizationId === organizationId && unused(candidate));
      return link ? { ...link } : null;
    },
    async startUpload(linkId, now, uploadPath) {
      const link = links.find((candidate) => candidate.id === linkId);
      if (!link || !unused(link) || new Date(link.expiresAt) <= new Date(now)) return false;
      link.uploadStartedAt = now;
      link.uploadPath = uploadPath;
      return true;
    },
    async completeUpload(input) {
      const link = links.find((candidate) => candidate.id === input.linkId);
      if (!link) return null;
      if (link.usedAt) {
        return link.bankDocumentId ? { documentId: link.bankDocumentId, created: false } : null;
      }
      if (link.cancelledAt || link.sweptAt || !link.uploadStartedAt) return null;
      if (link.uploadPath !== input.uploadPath) return null;
      const deadline = Math.max(
        new Date(link.expiresAt).getTime(),
        new Date(link.uploadStartedAt).getTime() + UPLOAD_SLOT_MS,
      );
      if (new Date(input.now).getTime() > deadline) return null;
      const id = nextId("doc");
      documents.push({
        id,
        organizationId: link.organizationId,
        authorizationId: link.authorizationId,
        kind: "bank_document",
        storagePath: input.storagePath,
        fileType: input.fileType,
        fileSize: input.fileSize,
        uploadedAt: input.now,
        deletedAt: null,
        alertedAt: null,
      });
      link.usedAt = input.now;
      link.bankDocumentId = id;
      return { documentId: id, created: true };
    },
    async listBankDocuments(organizationId) {
      return documents.filter((document) => document.organizationId === organizationId).map((d) => ({ ...d }));
    },
    async getBankDocument(id) {
      const document = documents.find((candidate) => candidate.id === id);
      return document ? { ...document } : null;
    },
    async listUploadsToSweep({ startedBefore, now }) {
      return links
        .filter(
          (link) =>
            !link.sweptAt &&
            link.uploadStartedAt !== null &&
            link.uploadStartedAt < startedBefore &&
            (link.usedAt !== null || link.cancelledAt !== null || link.expiresAt <= now),
        )
        .map((link) => ({ id: link.id, organizationId: link.organizationId, used: link.usedAt !== null }));
    },
    async claimSweep({ linkId, startedBefore, now }) {
      const link = links.find((candidate) => candidate.id === linkId);
      if (
        !link ||
        link.sweptAt ||
        !link.uploadStartedAt ||
        link.uploadStartedAt >= startedBefore ||
        !(link.usedAt || link.cancelledAt || link.expiresAt <= now)
      ) {
        return null;
      }
      link.sweptAt = now;
      const document = documents.find((candidate) => candidate.id === link.bankDocumentId);
      return { used: link.usedAt !== null, documentPath: document?.storagePath ?? null };
    },
    async releaseSweep(linkId) {
      const link = links.find((candidate) => candidate.id === linkId);
      if (link) delete link.sweptAt;
    },
    async listUnalertedDocuments(uploadedAfter) {
      return documents
        .filter((document) => !document.alertedAt && Date.parse(document.uploadedAt) >= Date.parse(uploadedAfter))
        .map((document) => ({ id: document.id, organizationId: document.organizationId }));
    },
    async markAlerted(documentId, now) {
      const document = documents.find((candidate) => candidate.id === documentId);
      if (document) document.alertedAt = now;
    },
    async markDeleted(id, now) {
      const document = documents.find((candidate) => candidate.id === id);
      if (!document || document.deletedAt) return false;
      document.deletedAt = now;
      return true;
    },
  };
  return store;
}

/** The bucket, in memory. A slot never overwrites a file already there. */
export function createInMemoryBankFiles() {
  const objects = new Map<string, Uint8Array>();
  let last: string | null = null;
  let failRemoves = 0;
  const files: BankFileStorage & {
    put(path: string, bytes: Uint8Array): void;
    paths(): string[];
    lastPath(): string | null;
    bytes(path: string): Uint8Array | undefined;
    failNextRemove(): void;
  } = {
    bytes: (path) => objects.get(path),
    failNextRemove() {
      failRemoves += 1;
    },
    put(path, bytes) {
      if (objects.has(path)) throw new Error("The resource already exists");
      objects.set(path, bytes);
      last = path;
    },
    paths: () => [...objects.keys()],
    lastPath: () => last,
    async createUploadSlot(path) {
      return { token: `slot:${path}` };
    },
    async copy(from, to) {
      const bytes = objects.get(from);
      if (!bytes) throw new Error("Object not found");
      if (!objects.has(to)) objects.set(to, bytes);
    },
    async removeFolder(folder, keep) {
      if (failRemoves > 0) {
        failRemoves -= 1;
        throw new Error("storage unavailable");
      }
      for (const path of [...objects.keys()]) {
        if (path.startsWith(`${folder}/`) && path !== keep) objects.delete(path);
      }
    },
    async read(path) {
      return objects.get(path) ?? null;
    },
    async remove(path) {
      if (failRemoves > 0) {
        failRemoves -= 1;
        throw new Error("storage unavailable");
      }
      objects.delete(path);
    },
    async signedDownloadUrl(path, fileName, seconds) {
      return `signed:${path}?download=${fileName}&seconds=${seconds}`;
    },
  };
  return files;
}

/** Records every alert attempt; `failNext(n)` makes the next n fail. */
export function createRecordingBankAlerts() {
  const sent: Array<Parameters<BankDocumentAlerts["bankDocumentReceived"]>[0]> = [];
  let failures = 0;
  return {
    sent,
    failNext(count: number) {
      failures = count;
    },
    async bankDocumentReceived(input) {
      sent.push(input);
      if (failures > 0) {
        failures -= 1;
        return "failed";
      }
      return "sent";
    },
  } satisfies BankDocumentAlerts & { sent: typeof sent; failNext(count: number): void };
}

export function createTestClock(start = "2026-12-18T15:00:00.000Z") {
  let now = new Date(start);
  return {
    now: () => new Date(now),
    advanceMinutes(minutes: number) {
      now = new Date(now.getTime() + minutes * 60 * 1000);
    },
    advanceDays(days: number) {
      now = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
    },
  };
}

export function createTestBankDocuments() {
  const ports = {
    store: createInMemoryBankDocumentStore(),
    files: createInMemoryBankFiles(),
    alerts: createRecordingBankAlerts(),
    clock: createTestClock(),
    siteUrl: testSiteUrl,
  };
  return { ...ports, service: createBankDocumentService(ports) };
}

/** A minimal file of each type, padded to `size` bytes. */
export function pdfBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  return bytes;
}

export function pngBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
}
