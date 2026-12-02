import { CANONICAL_SITE_URL } from "@/lib/siteUrl";

/** Hosts a public form may be posted from, besides the request's own host. */
const SITE_HOSTS = [
  new URL(CANONICAL_SITE_URL).host,
  new URL(CANONICAL_SITE_URL).host.replace(/^www\./, ""),
];

function hostOf(value: string): string | null {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Rejects cross-site form posts (CSRF) without needing JavaScript or a token.
 * Browsers send Origin on every POST, including a native form submit, so it
 * decides when present ("null" is rejected). Without Origin, Sec-Fetch-Site
 * decides, then Referer. A request with none of these is not from a modern
 * browser, so it cannot be a cross-site browser submission and is allowed;
 * rate limits still apply.
 */
export function isAllowedFormOrigin(
  headers: Pick<Headers, "get">,
  requestUrl: string,
): boolean {
  const allowed = new Set(
    [hostOf(requestUrl), ...SITE_HOSTS].filter((host): host is string => !!host),
  );

  const origin = headers.get("origin");
  if (origin !== null) {
    const host = origin === "null" ? null : hostOf(origin);
    return host !== null && allowed.has(host);
  }

  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite === "same-origin") return true;
  if (fetchSite === "cross-site") return false;

  const referer = headers.get("referer");
  if (referer) {
    const host = hostOf(referer);
    return host !== null && allowed.has(host);
  }

  // "same-site" or "none" without a Referer: only same-origin is trusted.
  return fetchSite === null || fetchSite === "none";
}
