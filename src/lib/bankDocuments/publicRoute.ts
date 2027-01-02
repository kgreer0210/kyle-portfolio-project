/**
 * Shared guard for the public Upload link routes (/api/bank-upload/*): a
 * small capped JSON body, a per-IP rate limit, and (for starting an
 * upload) Turnstile. Nothing here logs the link's secret, the IP, or the
 * body.
 */
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { readCappedBody } from "@/lib/readCappedBody";
import {
  createMemoryRateLimiter,
  getClientIp,
  hashForBucket,
  ipBucketKey,
  longestDenial,
} from "@/lib/rateLimit";
import { getSharedRateLimiter } from "@/lib/sharedRateLimiter";
import { getTurnstileConfig, verifyTurnstileToken } from "@/lib/turnstile";

/** The Turnstile action the upload page's widget uses. */
export const BANK_UPLOAD_TURNSTILE_ACTION = "bank_upload";

// A secret, a Turnstile token and two small fields.
const MAX_BODY_BYTES = 4 * 1024;

// Opening, starting and finishing one upload is a handful of calls; this
// leaves room for retries and a shared office address while stopping a
// script guessing secrets (which are 256-bit anyway). Each window has its
// own bucket, as in the chat: a shared key would merge their counters.
const RATE_LIMITS = [
  { bucket: "bank-upload-ip-m", limit: 20, windowSeconds: 60 },
  { bucket: "bank-upload-ip-h", limit: 60, windowSeconds: 60 * 60 },
];

const memoryLimiter = createMemoryRateLimiter();
let warnedTurnstileBypass = false;

export const tokenField = z.string().max(64);

/** No caching anywhere: each answer is about one secret link. */
export function bankUploadJson(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

export async function readBankUploadBody<T extends z.ZodType>(
  request: NextRequest,
  schema: T,
): Promise<z.infer<T> | null> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return null;
  const bytes = await readCappedBody(request, MAX_BODY_BYTES);
  if (!bytes) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Seconds to wait when this address is over its limit, else null. */
export async function bankUploadRateLimit(request: NextRequest): Promise<number | null> {
  const { limiter, hashSecret } = getSharedRateLimiter(memoryLimiter, "bank-upload");
  const ip = getClientIp(request.headers);
  const ipHash = hashForBucket(hashSecret, "bank-upload-ip", ip ? ipBucketKey(ip) : "unknown");
  return longestDenial(
    await limiter.hit(RATE_LIMITS.map(({ bucket, ...limit }) => ({ key: `${bucket}:${ipHash}`, ...limit }))),
  );
}

/**
 * Turnstile for starting an upload. Like the chat, missing configuration
 * bypasses it with a diagnostic log; the rate limit still applies.
 */
export async function verifyBankUploadTurnstile(
  request: NextRequest,
  token: string | undefined,
): Promise<"verified" | "rejected" | "unavailable"> {
  const config = getTurnstileConfig();
  if (!config.enabled) {
    if (!warnedTurnstileBypass) {
      warnedTurnstileBypass = true;
      console.warn(
        `[bank-upload][DIAGNOSTIC][NOT PRODUCTION SAFE] Turnstile bypassed: ${config.reason}`,
      );
    }
    return "verified";
  }
  const outcome = await verifyTurnstileToken({
    token,
    secret: config.secret,
    allowedHostnames: config.allowedHostnames,
    remoteIp: getClientIp(request.headers),
    expectedAction: BANK_UPLOAD_TURNSTILE_ACTION,
  });
  return outcome.status;
}

export function rateLimited(retryAfterSeconds: number) {
  const response = bankUploadJson({ status: "rate_limited" }, 429);
  response.headers.set("Retry-After", String(retryAfterSeconds));
  return response;
}
