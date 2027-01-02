import * as Sentry from "@sentry/nextjs";
import { readCappedBody } from "@/lib/readCappedBody";
import {
  MAX_TUNNEL_ENVELOPE_BYTES,
  SENTRY_INGEST_URL,
  TUNNEL_RESPONSE_HEADERS,
  prepareTunnelEnvelope,
} from "@/lib/sentryTunnel";
import { sentryTunnelRateLimit } from "@/lib/sentryTunnelRateLimit";

/**
 * The browser's Sentry tunnel. Forwards the envelope and nothing else: no
 * client IP, User-Agent, Origin, Referer or cookie reaches Sentry
 * (src/lib/sentryTunnel.ts). The IP only keys a per-instance rate limit.
 */
export async function POST(request: Request): Promise<Response> {
  const wait = await sentryTunnelRateLimit(request.headers);
  // The SDK stops sending until Retry-After has passed.
  if (wait !== null) return new Response(null, { status: 429, headers: { "Retry-After": String(wait) } });

  let body: Uint8Array | null;
  try {
    body = await readCappedBody(request, MAX_TUNNEL_ENVELOPE_BYTES);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (body === null) return new Response(null, { status: 413 });

  const prepared = prepareTunnelEnvelope(body);
  if (!prepared.ok) return new Response(null, { status: prepared.status });

  try {
    const upstream = await Sentry.suppressTracing(() =>
      fetch(SENTRY_INGEST_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-sentry-envelope" },
        body: prepared.body as BodyInit,
        signal: AbortSignal.timeout(10_000),
      }),
    );
    const headers = new Headers();
    for (const name of TUNNEL_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers });
  } catch {
    // No logging: the error could only describe Sentry being unreachable.
    return new Response(null, { status: 502 });
  }
}
