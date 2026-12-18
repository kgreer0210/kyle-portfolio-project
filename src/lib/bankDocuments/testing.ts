/**
 * In-memory fakes for the Bank document service's ports. Tests seed a
 * client, act through the service, and assert on what the service returns
 * and what the fakes hold (files, alerts), never on which port was called.
 * The fake store keeps the database functions' rules
 * (20261218120000_bank_documents.sql), which the SQL tests pin.
 */
import {
  createBankDocumentService,
  UPLOAD_SLOT_MS,
  type BankDocumentAlerts,
  type BankDocumentRecord,
  type BankDocumentStore,
  type BankFileStorage,
  type BankOrganization,
  type UploadLinkRecord,
} from "@/lib/bankDocuments/service";

export const testSiteUrl = "https://kygr.test";

export function createInMemoryBankDocumentStore() {
  const organizations = new Map<string, BankOrganization>();
  const links: Array<UploadLinkRecord & { tokenHash: string; sweptAt?: string }> = [];
  const documents: BankDocumentRecord[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${(seq += 1)}`;
  const unused = (link: UploadLinkRecord) => !link.usedAt && !link.cancelledAt;

  function cancelUnused(organizationId: string, now: string): string[] {
    const cancelled: string[] = [];
    for (const link of links) {
      if (link.organizationId === organizationId && unused(link)) {
        link.cancelledAt = now;
        cancelled.push(link.id);
      }
    }
    return cancelled;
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
    async createUploadLink(input) {
      if (!organizations.has(input.organizationId)) return null;
      const replacedLinkIds = cancelUnused(input.organizationId, input.now);
      const id = nextId("link");
      links.push({
        id,
        organizationId: input.organizationId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        usedAt: null,
        cancelledAt: null,
        uploadStartedAt: null,
        uploadPath: null,
        bankDocumentId: null,
      });
      return { linkId: id, replacedLinkIds };
    },
    async cancelUploadLinks(organizationId, now) {
      return cancelUnused(organizationId, now);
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
        storagePath: input.storagePath,
        fileType: input.fileType,
        fileSize: input.fileSize,
        uploadedAt: input.now,
        revocationDate: null,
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
    async setRevocationDate(id, revocationDate) {
      const document = documents.find((candidate) => candidate.id === id);
      if (!document || document.deletedAt) return false;
      document.revocationDate = revocationDate;
      return true;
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
    async listUnalertedDocuments() {
      return documents
        .filter((document) => !document.alertedAt)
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
