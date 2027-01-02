/**
 * Per-IP limit for the public Sentry tunnel (`/monitoring`). Server-only:
 * `src/lib/sentryTunnel.ts` is shared with the browser and can't import the
 * rate limiter.
 *
 * It counts in memory on each instance and never in the database. Every
 * page view sends several envelopes (`tracesSampleRate: 1`), so a database
 * write per envelope would load Supabase for ordinary browsing, store a
 * hashed IP for every visitor, and hold up error reports whenever Supabase
 * is slow. The limit protects the instance doing the work, which is what a
 * per-instance count bounds.
 */
import {
  createMemoryRateLimiter,
  ephemeralRateLimitSecret,
  getClientIp,
  hashForBucket,
  ipBucketKey,
  longestDenial,
} from "@/lib/rateLimit";

/**
 * A page view or navigation sends a few envelopes (sessions, spans, errors)
 * and the SDK holds at most 64 in flight, so this leaves room for a burst of
 * errors and for several people behind one address.
 */
export const SENTRY_TUNNEL_RATE_LIMIT = { limit: 300, windowSeconds: 60 } as const;

const memoryLimiter = createMemoryRateLimiter();

/** Counts one request. Returns the seconds to wait when over the limit, or null. */
export async function sentryTunnelRateLimit(headers: Pick<Headers, "get">): Promise<number | null> {
  const ip = getClientIp(headers);
  const ipHash = hashForBucket(ephemeralRateLimitSecret, "sentry-tunnel-ip", ip ? ipBucketKey(ip) : "unknown");
  return longestDenial(await memoryLimiter.hit([{ key: `sentry-tunnel-ip:${ipHash}`, ...SENTRY_TUNNEL_RATE_LIMIT }]));
}
