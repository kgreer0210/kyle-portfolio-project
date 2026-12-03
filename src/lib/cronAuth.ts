import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time bearer check for scheduled jobs. Vercel Cron sends
 * `Authorization: Bearer $CRON_SECRET`; with no secret set, nothing passes.
 * Both sides are hashed first so lengths match and timing leaks nothing.
 */
export function isAuthorizedCron(authorization: string | null, secret: string | undefined) {
  if (!secret || !authorization) {
    return false;
  }
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}
