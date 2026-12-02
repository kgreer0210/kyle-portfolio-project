import { createAdminSupabaseClient } from "@/lib/supabase";
import {
  createSupabaseRateLimiter,
  ephemeralRateLimitSecret,
  safeErrorCode,
  withFallback,
  type RateLimiter,
} from "@/lib/rateLimit";

const warnedMissingSecret = new Set<string>();

/**
 * The cross-instance rate limiter used by public routes: the Supabase
 * `chat_rate_limit_hit` RPC, keyed with HMACs under RATE_LIMIT_SECRET, falling
 * back to the route's per-instance `memory` limiter when the database errors.
 * Without RATE_LIMIT_SECRET it uses only `memory` and an ephemeral secret.
 * Call per request so env changes and a missing Supabase config are caught.
 */
export function getSharedRateLimiter(
  memory: RateLimiter,
  logTag: string,
): { limiter: RateLimiter; hashSecret: string } {
  const secret = process.env.RATE_LIMIT_SECRET;
  if (!secret) {
    if (!warnedMissingSecret.has(logTag)) {
      warnedMissingSecret.add(logTag);
      console.warn(
        `[${logTag}][DIAGNOSTIC][NOT PRODUCTION SAFE] RATE_LIMIT_SECRET is not set; using per-instance rate limits only.`,
      );
    }
    return { limiter: memory, hashSecret: ephemeralRateLimitSecret };
  }

  return {
    limiter: withFallback(
      // Built per call so a missing Supabase env var is caught by the
      // fallback instead of failing the request.
      {
        hit: (checks) =>
          createSupabaseRateLimiter(createAdminSupabaseClient()).hit(checks),
      },
      memory,
      (error) =>
        console.error(
          `[${logTag}] Rate limit store failed; using per-instance limits:`,
          // A safe code only: provider messages can carry request data.
          safeErrorCode(error),
        ),
    ),
    hashSecret: secret,
  };
}
