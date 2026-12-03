/**
 * The browser's Sentry tunnel (`/monitoring`, src/app/monitoring/route.ts).
 *
 * The SDK's own `tunnelRoute` forwards the visitor's IP (as
 * `X-Sentry-Forwarded-For` and `X-Forwarded-For`), User-Agent, client hints,
 * Origin and Referer to Sentry. This tunnel forwards only the envelope, with
 * a fixed Content-Type, so none of those reach Sentry. It accepts only our
 * own DSN (so it can't be used to post anywhere else), and it doesn't trust
 * the browser's scrubbing: it re-scrubs the envelope header's DSC (the
 * `baggage` values) and every item with the same rules as the SDK hooks
 * (src/lib/sentryScrub.ts), and drops any item type it doesn't know.
 *
 * Pure TypeScript, no Node imports: the DSN is shared with the browser config.
 */
import { scrubEnvelopeHeader, scrubEvent, scrubSpan } from "@/lib/sentryScrub";

/** The project's DSN (public by design: it is in every browser bundle). */
export const SENTRY_DSN =
  "https://804ea492e710ed79b0f8f1bc6990f0e2@o4507206586597376.ingest.us.sentry.io/4511780019372032";

/** Where the tunnel posts, built from `SENTRY_DSN`. */
export const SENTRY_INGEST_URL =
  "https://o4507206586597376.ingest.us.sentry.io/api/4511780019372032/envelope/?sentry_version=7&sentry_key=804ea492e710ed79b0f8f1bc6990f0e2";

/** The browser's path for the tunnel (Sentry.init `tunnel`). */
export const SENTRY_TUNNEL_PATH = "/monitoring";

/** No session replay or attachments are sent; errors and spans are small. */
export const MAX_TUNNEL_ENVELOPE_BYTES = 1024 * 1024;

export type PreparedEnvelope = { ok: true; body: Uint8Array } | { ok: false; status: 400 | 403 };

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Session attributes the SDK may fill from the browser. */
const SESSION_DROPPED_ATTRS = ["ip_address", "user_agent"];

function scrubSessionAttrs(value: unknown) {
  if (!isRecord(value) || !isRecord(value.attrs)) return;
  for (const key of SESSION_DROPPED_ATTRS) delete value.attrs[key];
}

/**
 * The item types the browser SDK sends us, each with its scrubber. Anything
 * else (attachments, replays, profiles, feedback, unknown types) is dropped.
 */
const ITEM_SCRUBBERS: Record<string, (payload: unknown) => void> = {
  event: (payload) => scrubEvent(payload),
  transaction: (payload) => scrubEvent(payload),
  // Streamed spans: a container `{ items: [...] }`; static: one span.
  span: (payload) => {
    if (isRecord(payload) && Array.isArray(payload.items)) payload.items.forEach((span) => scrubSpan(span));
    else scrubSpan(payload);
  },
  session: (payload) => {
    scrubSessionAttrs(payload);
    scrubEvent(payload);
  },
  sessions: (payload) => {
    scrubSessionAttrs(payload);
    scrubEvent(payload);
  },
  client_report: (payload) => scrubEvent(payload),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return undefined;
  }
}

/** A string field, kept only if it is a short string (IDs, versions, timestamps). */
function shortString(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.length <= max ? value : undefined;
}

/** Keep only the defined entries. */
function defined(fields: Rec): Rec {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/**
 * The envelope header, rebuilt from the fields Sentry needs: the DSN (ours),
 * the event ID, when it was sent, the SDK's name and version, and the DSC
 * (`trace`) after scrubbing. Anything else the browser put there is dropped.
 */
function rebuildEnvelopeHeader(header: Rec): Rec {
  scrubEnvelopeHeader([header]);
  const sdk = isRecord(header.sdk)
    ? defined({ name: shortString(header.sdk.name), version: shortString(header.sdk.version) })
    : undefined;
  let trace: Rec | undefined;
  if (isRecord(header.trace)) {
    trace = {};
    // Already reduced to the DSC's known keys; keep only scalar values.
    for (const [key, value] of Object.entries(header.trace)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") trace[key] = value;
    }
  }
  return defined({
    event_id: shortString(header.event_id, 64),
    sent_at: shortString(header.sent_at, 64),
    dsn: SENTRY_DSN,
    sdk: sdk && Object.keys(sdk).length > 0 ? sdk : undefined,
    trace,
  });
}

/**
 * An item header, rebuilt: its type, the recomputed length, and for span
 * containers the content type and item count Sentry needs to read them.
 */
function rebuildItemHeader(itemHeader: Rec, type: string, length: number): Rec {
  return defined({
    type,
    length,
    content_type: shortString(itemHeader.content_type, 100),
    item_count:
      typeof itemHeader.item_count === "number" && Number.isInteger(itemHeader.item_count)
        ? itemHeader.item_count
        : undefined,
  });
}

/** The next line of `body` from `offset`: its bytes and where the one after starts. */
function readLine(body: Uint8Array, offset: number): { line: Uint8Array; next: number } {
  const newline = body.indexOf(0x0a, offset);
  return newline === -1
    ? { line: body.subarray(offset), next: body.byteLength }
    : { line: body.subarray(offset, newline), next: newline + 1 };
}

/**
 * Validates the envelope's header line (our DSN only) and returns the body to
 * forward: the header rebuilt from its known fields (DSC scrubbed), each
 * known item re-scrubbed and re-serialized under a rebuilt item header (with
 * its `length` recomputed), unknown or malformed items dropped. No other
 * field the browser sent in a header is passed through.
 */
export function prepareTunnelEnvelope(body: Uint8Array): PreparedEnvelope {
  const first = readLine(body, 0);
  const header = parseJson(first.line);
  if (!isRecord(header)) return { ok: false, status: 400 };
  if (header.dsn !== SENTRY_DSN) return { ok: false, status: 403 };
  const lines: string[] = [JSON.stringify(rebuildEnvelopeHeader(header))];
  let offset = first.next;
  while (offset < body.byteLength) {
    const itemHeaderLine = readLine(body, offset);
    offset = itemHeaderLine.next;
    if (itemHeaderLine.line.byteLength === 0) continue;
    const itemHeader = parseJson(itemHeaderLine.line);
    if (!isRecord(itemHeader)) return { ok: false, status: 400 };

    let payloadBytes: Uint8Array;
    if (typeof itemHeader.length === "number") {
      const length = itemHeader.length;
      if (!Number.isInteger(length) || length < 0 || offset + length > body.byteLength) {
        return { ok: false, status: 400 };
      }
      payloadBytes = body.subarray(offset, offset + length);
      offset += length;
      if (body[offset] === 0x0a) offset += 1;
    } else {
      const payloadLine = readLine(body, offset);
      payloadBytes = payloadLine.line;
      offset = payloadLine.next;
    }

    const type = typeof itemHeader.type === "string" ? itemHeader.type : "";
    const scrub = Object.prototype.hasOwnProperty.call(ITEM_SCRUBBERS, type) ? ITEM_SCRUBBERS[type] : undefined;
    if (!scrub) continue;
    const payload = parseJson(payloadBytes);
    if (!isRecord(payload)) continue;
    scrub(payload);
    const serialized = JSON.stringify(payload);
    lines.push(
      JSON.stringify(rebuildItemHeader(itemHeader, type, encoder.encode(serialized).byteLength)),
      serialized,
    );
  }

  return { ok: true, body: encoder.encode(`${lines.join("\n")}\n`) };
}

/** The only headers of Sentry's answer the browser SDK reads. */
export const TUNNEL_RESPONSE_HEADERS = ["content-type", "retry-after", "x-sentry-rate-limits"];
