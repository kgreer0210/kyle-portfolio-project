/**
 * Constant-time bearer check for scheduled jobs. Vercel Cron sends
 * `Authorization: Bearer $CRON_SECRET`; with no secret set, nothing passes.
 */
export function isAuthorizedCron(authorization: string | null, secret: string | undefined) {
  if (!secret || !authorization) {
    return false;
  }
  const expected = `Bearer ${secret}`;
  if (authorization.length !== expected.length) {
    return false;
  }
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= authorization.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}
