/**
 * The files an ACH authorization may hold, shared by the server and the
 * upload forms (no Node APIs here, so the browser bundle can import it).
 */

/** The largest file accepted (the bucket enforces it too). */
export const MAX_BANK_DOCUMENT_BYTES = 10 * 1024 * 1024;

/**
 * Which slot of an ACH authorization a file fills: the signed form, or the
 * Bank document (a voided check or direct deposit form).
 */
export type BankFileKind = "signed_form" | "bank_document";

export type BankFileType = "pdf" | "jpg" | "png";

/** The content type each accepted file is stored and served with. */
export const BANK_FILE_MIME_TYPES: Record<BankFileType, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  png: "image/png",
};

/** What the file picker offers. */
export const BANK_FILE_ACCEPT = ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png";

/** The accepted type a browser declared, or null. */
export function bankFileTypeFromMime(mime: unknown): BankFileType | null {
  if (mime === "application/pdf") return "pdf";
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  return null;
}

/**
 * The content type to declare for a picked file: its own when accepted,
 * else from its extension (some browsers leave a PDF's type blank). Null
 * for anything else. The server still checks the file's real bytes.
 */
export function bankUploadMimeType(file: { name: string; type: string }): string | null {
  if (bankFileTypeFromMime(file.type)) return file.type;
  if (file.type) return null;
  const extension = file.name.toLowerCase().split(".").pop();
  if (extension === "pdf") return BANK_FILE_MIME_TYPES.pdf;
  if (extension === "jpg" || extension === "jpeg") return BANK_FILE_MIME_TYPES.jpg;
  if (extension === "png") return BANK_FILE_MIME_TYPES.png;
  return null;
}
