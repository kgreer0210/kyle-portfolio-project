import { maxTicketAttachmentBytes, maxTicketAttachmentsPerSubmission } from "@/lib/crm";

/** What an inbound email carries, and whether a person wrote it. */

export interface InboundAttachmentInfo {
  filename: string | null;
  content_type: string;
  content_disposition: string | null;
  /** Matches `cid:` references in the HTML when it was fetched with `html_format: "cid"`. */
  content_id?: string | null;
  size: number;
  download_url: string;
}

export interface InboundEmailContent {
  text: string | null;
  html: string | null;
  headers?: Record<string, string> | null;
  /** Resend's DMARC result, computed by its receiving server. */
  dmarc?: string | null;
}

/* ------------------------------------------------------------------ */
/*  Automated mail                                                     */
/* ------------------------------------------------------------------ */

const AUTOMATED_SENDER = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)([+.-][^@]*)?@/i;
const AUTOMATED_SUBJECT =
  /^\s*(automatic reply|auto(matic)?[- ]?(reply|response)|autoreply|out of (the )?office|undeliverable|undelivered mail|delivery status notification|mail delivery (failed|subsystem)|returned mail|delivery has failed)\b/i;

/** Auto-replies, bounces and bulk or mailing-list mail. */
export function isAutomatedEmail(input: {
  from: string | null;
  subject?: string | null;
  headers?: Record<string, string> | null;
}): boolean {
  if (input.from && AUTOMATED_SENDER.test(input.from)) return true;
  if (input.subject && AUTOMATED_SUBJECT.test(input.subject)) return true;

  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers.set(name.toLowerCase(), String(value ?? "").trim().toLowerCase());
  }
  const autoSubmitted = headers.get("auto-submitted");
  if (autoSubmitted && !autoSubmitted.startsWith("no")) return true;
  if (["x-autoreply", "x-autorespond", "x-autoreply-from", "list-id", "list-unsubscribe"].some((h) => headers.has(h))) {
    return true;
  }
  if (/^(bulk|junk|list|auto_reply)$/.test(headers.get("precedence") ?? "")) return true;
  if (headers.get("return-path") === "<>") return true;
  return (headers.get("content-type") ?? "").startsWith("multipart/report");
}

/* ------------------------------------------------------------------ */
/*  Choosing attachments                                               */
/* ------------------------------------------------------------------ */

/** Inline images smaller than this are signature logos, icons and pixels. */
export const MIN_INLINE_IMAGE_BYTES = 10 * 1024;

const SIGNATURE_TYPES = new Set(["application/pkcs7-signature", "application/x-pkcs7-signature"]);

const HTML_QUOTE_START =
  /<blockquote|class\s*=\s*["']?[^"'>]*\b(gmail_quote|yahoo_quoted|moz-cite-prefix|protonmail_quote)|id\s*=\s*["']?(divRplyFwdMsg|appendonsend|mail-editor-reference-message-container)/i;

function declaredType(contentType: string | null | undefined): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

function isInline(info: InboundAttachmentInfo): boolean {
  return declaredType(info.content_disposition) === "inline";
}

function looksLikeImage(info: InboundAttachmentInfo): boolean {
  return declaredType(info.content_type).startsWith("image/") || /\.(hei[cf]|jpe?g|png|gif|webp)$/i.test(info.filename ?? "");
}

function contentIds(html: string): Set<string> {
  const ids = new Set<string>();
  for (const match of html.matchAll(/cid:([^"'\s>)]+)/gi)) {
    try {
      ids.add(decodeURIComponent(match[1]).toLowerCase());
    } catch {
      ids.add(match[1].toLowerCase());
    }
  }
  return ids;
}

/** Content IDs the HTML shows only inside the quoted history. */
function quotedOnlyContentIds(html: string | null): Set<string> {
  if (!html) return new Set();
  const start = html.search(HTML_QUOTE_START);
  if (start === -1) return new Set();
  const fresh = contentIds(html.slice(0, start));
  return new Set([...contentIds(html.slice(start))].filter((id) => !fresh.has(id)));
}

/**
 * The files a reply meant to send, split into those within the per-reply
 * limits and a count of those over them. Inline files count (iPhones send
 * photos inline), after regular attachments. Empty parts, S/MIME
 * signatures, small inline images and embedded images shown only in the
 * quoted history aren't files anyone meant to send, so they don't count.
 */
export function selectInboundAttachments(
  infos: InboundAttachmentInfo[],
  html: string | null,
): { keep: InboundAttachmentInfo[]; skipped: number } {
  const quoted = quotedOnlyContentIds(html);
  const meant = infos.filter((info) => {
    if (info.size <= 0) return false;
    if (SIGNATURE_TYPES.has(declaredType(info.content_type)) || info.filename?.toLowerCase() === "smime.p7s") {
      return false;
    }
    if (isInline(info) && looksLikeImage(info) && info.size < MIN_INLINE_IMAGE_BYTES) return false;
    const id = info.content_id?.trim().replace(/^<|>$/g, "").toLowerCase();
    return !(id && quoted.has(id));
  });
  const ordered = [...meant.filter((info) => !isInline(info)), ...meant.filter(isInline)];
  const keep = ordered
    .filter((info) => info.size <= maxTicketAttachmentBytes)
    .slice(0, maxTicketAttachmentsPerSubmission);
  return { keep, skipped: meant.length - keep.length };
}

/** The body of a reply that carried only files. */
export function attachmentOnlyBody(count: number): string {
  return count === 1 ? "[1 attachment received]" : `[${count} attachments received]`;
}

/* ------------------------------------------------------------------ */
/*  File types                                                         */
/* ------------------------------------------------------------------ */

const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx"]);
const HEIF_BRANDS = new Set(["mif1", "msf1"]);

/** Types checked against the file's first bytes. */
const SNIFFED_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
  "application/pdf",
]);

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** The type the file's first bytes show, or null for any other format. */
export function sniffAttachmentType(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (/^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  if (ascii(bytes, 0, 5) === "%PDF-") return "application/pdf";
  if (ascii(bytes, 4, 8) === "ftyp") {
    const major = ascii(bytes, 8, 12);
    if (HEIC_BRANDS.has(major)) return "image/heic";
    if (HEIF_BRANDS.has(major)) {
      const boxSize = Math.min(((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0, bytes.length);
      const compatible: string[] = [];
      for (let at = 16; at + 4 <= boxSize; at += 4) compatible.push(ascii(bytes, at, at + 4));
      if (compatible.some((brand) => brand === "avif" || brand === "avis")) return "image/avif";
      return compatible.some((brand) => HEIC_BRANDS.has(brand)) ? "image/heic" : "image/heif";
    }
  }
  return null;
}

/**
 * The file as it will be stored. HEIC and HEIF photos are accepted on
 * purpose: Ticket attachments take any type and open as downloads. Common
 * image and PDF types come from the bytes; a file that claims one of them
 * without matching is stored as plain binary.
 */
export async function withCheckedType(file: File): Promise<File> {
  const sniffed = sniffAttachmentType(new Uint8Array(await file.slice(0, 64).arrayBuffer()));
  const declared = declaredType(file.type);
  const type = sniffed ?? (SNIFFED_TYPES.has(declared) || !declared ? "application/octet-stream" : declared);
  return type === file.type ? file : new File([file], file.name, { type });
}
