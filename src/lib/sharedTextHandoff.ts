/**
 * Carrying a text shared from Android's share sheet to the quick-add screen
 * (`/admin/tickets/new`) without it ever landing in a URL, browser history,
 * a login redirect or a request log.
 *
 * The share target POSTs the text to `/api/share-target`, which keeps it in
 * short-lived, httpOnly cookies scoped to the quick-add path and redirects
 * with only an opaque random reference (`?share=<id>`). The reference
 * survives sign-in like any query string; the page reads the text back only
 * if the cookie's reference matches and hasn't expired. The text stays on
 * Kyle's device: nothing is stored on the server.
 */
import { quickAddPath } from "@/lib/adminManifest";

export const SHARE_COOKIE_PREFIX = "kygr_share_";
/** Long enough to sign in with a passkey or email, short enough to go stale. */
export const SHARE_TTL_SECONDS = 15 * 60;
/** The quick-add form's limit (LoggedTicketForm). */
const MAX_SHARED_CHARS = 5000;
/** One cookie must stay under ~4 KB with its name and attributes. */
const CHUNK_CHARS = 3600;
/** Enough for 5,000 characters of mostly-ASCII text; longer shares are cut. */
export const MAX_SHARE_CHUNKS = 3;

export const shareCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: quickAddPath,
};

export function shareCookieName(index: number) {
  return `${SHARE_COOKIE_PREFIX}${index}`;
}

const REFERENCE = /^[0-9a-f]{32}$/;

export function isShareReference(value: unknown): value is string {
  return typeof value === "string" && REFERENCE.test(value);
}

export function newShareReference(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

interface SharePayload {
  /** The opaque reference in the redirect URL. */
  ref: string;
  /** Expiry, epoch milliseconds. */
  exp: number;
  text: string;
  truncated: boolean;
}

function encode(payload: SharePayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * The cookie values that carry `text` under `reference`, at most
 * MAX_SHARE_CHUNKS of them. Text that doesn't fit is cut at a character
 * boundary and marked truncated, so the page can say so.
 */
export function packSharedText(
  text: string,
  reference: string,
  now: Date,
): { values: string[]; truncated: boolean } {
  let chars = Array.from(text.slice(0, MAX_SHARED_CHARS * 2)).slice(0, MAX_SHARED_CHARS);
  let truncated = chars.length < Array.from(text).length;
  const exp = now.getTime() + SHARE_TTL_SECONDS * 1000;
  let encoded = encode({ ref: reference, exp, text: chars.join(""), truncated });
  while (encoded.length > CHUNK_CHARS * MAX_SHARE_CHUNKS) {
    chars = chars.slice(0, Math.floor(chars.length * 0.9));
    truncated = true;
    encoded = encode({ ref: reference, exp, text: chars.join(""), truncated });
  }
  const values: string[] = [];
  for (let start = 0; start < encoded.length; start += CHUNK_CHARS) {
    values.push(encoded.slice(start, start + CHUNK_CHARS));
  }
  return { values, truncated };
}

/**
 * The shared text for `reference`, or null when there's none, it expired,
 * or the cookies belong to another share.
 */
export function unpackSharedText(
  reference: string | undefined,
  readCookie: (name: string) => string | undefined,
  now: Date,
): { text: string; truncated: boolean } | null {
  if (!isShareReference(reference)) return null;
  let encoded = "";
  for (let index = 0; index < MAX_SHARE_CHUNKS; index += 1) {
    const value = readCookie(shareCookieName(index));
    if (!value) break;
    encoded += value;
  }
  if (!encoded) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<SharePayload>;
    if (payload.ref !== reference) return null;
    if (typeof payload.exp !== "number" || payload.exp <= now.getTime()) return null;
    if (typeof payload.text !== "string") return null;
    return { text: payload.text, truncated: payload.truncated === true };
  } catch {
    return null;
  }
}
