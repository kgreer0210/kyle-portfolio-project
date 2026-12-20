/**
 * Pure rules for Bank documents and Upload links (see GLOSSARY.md and
 * docs/domain/bank-documents.md). Nothing here touches storage or the
 * network.
 */
import { createHash, randomBytes } from "node:crypto";
import type { BankFileKind, BankFileType } from "@/lib/bankDocuments/fileTypes";

export {
  BANK_FILE_MIME_TYPES,
  MAX_BANK_DOCUMENT_BYTES,
  bankFileTypeFromMime,
  type BankFileKind,
  type BankFileType,
} from "@/lib/bankDocuments/fileTypes";

/** An unused Upload link stops working this long after Kyle makes it. */
export const UPLOAD_LINK_TTL_DAYS = 7;

/** How long Robins Financial Credit Union requires the files after revocation. */
export const RETENTION_YEARS = 2;

export type UploadLinkState = "open" | "used" | "expired" | "cancelled";

export interface UploadLinkTimes {
  expiresAt: string;
  usedAt: string | null;
  cancelledAt: string | null;
}

/** When a link made at `now` expires. */
export function uploadLinkExpiry(now: Date): string {
  return new Date(now.getTime() + UPLOAD_LINK_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** A used link stays used; otherwise cancelled, then expired, then open. */
export function uploadLinkState(link: UploadLinkTimes, now: Date): UploadLinkState {
  if (link.usedAt) return "used";
  if (link.cancelledAt) return "cancelled";
  if (now.getTime() >= new Date(link.expiresAt).getTime()) return "expired";
  return "open";
}

/** 32 random bytes, base64url: the secret in an Upload link's fragment. */
export function newUploadToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The only form of the secret the database keeps. */
export function hashUploadToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** True when `value` could be a secret from `newUploadToken`. */
export function isUploadTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/**
 * The last day an ACH authorization's files must be kept: two years past
 * its Revocation date (YYYY-MM-DD). A Feb 29 revocation is kept until
 * Mar 1, never less. Null while it is active.
 */
export function keepUntil(revocationDate: string | null): string | null {
  if (!revocationDate) return null;
  const [year, month, day] = revocationDate.split("-").map(Number);
  const date = new Date(Date.UTC(year + RETENTION_YEARS, month - 1, day));
  return date.toISOString().slice(0, 10);
}

/**
 * Deleting is always allowed, but a file of an active ACH authorization,
 * or of one whose keep-until date has not been reached, needs the
 * retention warning.
 * `today` is a YYYY-MM-DD date.
 */
export function deletionNeedsRetentionWarning(
  authorization: { revocationDate: string | null },
  today: string,
): boolean {
  const until = keepUntil(authorization.revocationDate);
  return until === null || today < until;
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value);
}

/** The bytes the type check needs from the start of a file. */
export const SNIFF_BYTES = 8;

/** The file's real type from its first bytes, or null for anything else. */
export function sniffBankFileType(bytes: Uint8Array): BankFileType | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf"; // %PDF-
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpg";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  return null;
}

/** The two files an ACH authorization needs, in the order the card shows. */
export const BANK_FILE_KINDS = ["signed_form", "bank_document"] as const satisfies readonly BankFileKind[];

const DOWNLOAD_LABELS: Record<BankFileKind, string> = {
  signed_form: "signed ACH authorization",
  bank_document: "bank document",
};

/**
 * The name a download gets, e.g. "Acme – bank document – 2026-12-18.pdf"
 * or "Acme – signed ACH authorization – 2026-12-20.pdf".
 * The client's own file name is never kept: it may hold an account number.
 */
export function bankDocumentFileName(input: {
  kind: BankFileKind;
  organizationName: string;
  uploadedOn: string;
  fileType: BankFileType;
}): string {
  const client =
    input.organizationName
      .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim() || "Client";
  return `${client} – ${DOWNLOAD_LABELS[input.kind]} – ${input.uploadedOn}.${input.fileType}`;
}

/** The first name the upload page greets, or null. */
export function clientFirstName(primaryContactName: string | null): string | null {
  const first = primaryContactName?.trim().split(/\s+/)[0];
  return first ? first : null;
}

/** A YYYY-MM-DD date in Kyle's time zone (Georgia). */
export function easternDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
