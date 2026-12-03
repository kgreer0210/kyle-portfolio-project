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

/** The next line of `body` from `offset`: its bytes and where the one after starts. */
function readLine(body: Uint8Array, offset: number): { line: Uint8Array; next: number } {
  const newline = body.indexOf(0x0a, offset);
  return newline === -1
    ? { line: body.subarray(offset), next: body.byteLength }
    : { line: body.subarray(offset, newline), next: newline + 1 };
}

/**
 * Validates the envelope's header line (our DSN only) and returns the body to
 * forward: the header's DSC scrubbed, each known item re-scrubbed and
 * re-serialized (with its `length` recomputed), unknown or malformed items
 * dropped.
 */
export function prepareTunnelEnvelope(body: Uint8Array): PreparedEnvelope {
  const first = readLine(body, 0);
  const header = parseJson(first.line);
  if (!isRecord(header)) return { ok: false, status: 400 };
  if (header.dsn !== SENTRY_DSN) return { ok: false, status: 403 };
  scrubEnvelopeHeader([header]);

  const lines: string[] = [JSON.stringify(header)];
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

    const scrub = typeof itemHeader.type === "string" ? ITEM_SCRUBBERS[itemHeader.type] : undefined;
    if (!scrub) continue;
    const payload = parseJson(payloadBytes);
    if (!isRecord(payload)) continue;
    scrub(payload);
    const serialized = JSON.stringify(payload);
    lines.push(JSON.stringify({ ...itemHeader, length: encoder.encode(serialized).byteLength }), serialized);
  }

  return { ok: true, body: encoder.encode(`${lines.join("\n")}\n`) };
}

/** The only headers of Sentry's answer the browser SDK reads. */
export const TUNNEL_RESPONSE_HEADERS = ["content-type", "retry-after", "x-sentry-rate-limits"];
