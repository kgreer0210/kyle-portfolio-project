/**
 * Live Google reviews for the homepage, read server-side from the Google
 * Business Profile API. Server-only: it holds the OAuth client secret and
 * refresh token, and nothing token-shaped ever leaves this module. The result
 * is plain review data safe to pass to client components.
 *
 * Any problem falls back to the static list in `src/data/testimonials.ts`, so
 * the page never breaks. That same list is the overlay that adds role,
 * company, and excerpt to a live review, matched by the reviewer's name.
 */
import * as Sentry from "@sentry/nextjs";
import { testimonials } from "../data/testimonials";
import type { ReviewSummary, Testimonial } from "../types";

export type GoogleReviewsResult =
  | { status: "live"; reviews: Testimonial[]; summary: ReviewSummary | null }
  | {
      status: "unconfigured" | "failed" | "empty";
      reviews: Testimonial[];
      summary: null;
    };

type Env = Record<string, string | undefined>;

/** The carousel shows at most this many reviews, newest first. */
export const MAX_LIVE_REVIEWS = 10;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const withPageToken = (url: string, pageToken?: string) =>
  pageToken ? `${url}&pageToken=${encodeURIComponent(pageToken)}` : url;
const ACCOUNTS_URL =
  "https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20";
const LOCATIONS_URL = (account: string) =>
  `https://mybusinessbusinessinformation.googleapis.com/v1/${account}/locations?readMask=name&pageSize=100`;
const REVIEWS_URL = (account: string, location: string) =>
  `https://mybusiness.googleapis.com/v4/${account}/${location}/reviews?pageSize=50`;
/**
 * Upper bound on pages per list so a misbehaving API can't loop forever.
 * Google orders reviews by update time, not creation time, so every page is
 * read to find the newest ten; 20 pages is 1,000 reviews.
 */
const MAX_PAGES = 20;
/** How Google itself labels a reviewer who chose to stay anonymous. */
const ANONYMOUS_REVIEWER = "A Google user";
const REQUEST_TIMEOUT_MS = 10_000;

const STAR_RATINGS: Record<string, number> = {
  ONE: 1,
  TWO: 2,
  THREE: 3,
  FOUR: 4,
  FIVE: 5,
};

type Step = "token" | "accounts" | "locations" | "reviews";

/** A failure safe to report: the step and HTTP status, never a body. */
class GoogleReviewsError extends Error {
  constructor(
    readonly step: Step,
    readonly reason: string,
    readonly httpStatus?: number,
  ) {
    super(`Google reviews ${step} failed: ${reason}`);
  }
}

interface ApiReview {
  reviewId?: string;
  reviewer?: { displayName?: string; isAnonymous?: boolean };
  starRating?: string;
  comment?: string;
  createTime?: string;
}

interface ApiReviewsPage {
  reviews?: ApiReview[];
  averageRating?: number;
  totalReviewCount?: number;
  nextPageToken?: string;
}

const fallback = (
  status: "unconfigured" | "failed" | "empty",
): GoogleReviewsResult => ({ status, reviews: testimonials, summary: null });

/**
 * Next patches `fetch` and, during `next build`, writes even POST responses to
 * its data cache. The OAuth access token must never be cached or reused after
 * it expires, and the page itself is what ISR caches, so call Google through
 * the original fetch Next keeps. Falls back to `fetch` if that ever goes away.
 */
function unpatchedFetch(): typeof fetch {
  const patched = globalThis.fetch as typeof fetch & {
    _nextOriginalFetch?: typeof fetch;
  };
  return patched._nextOriginalFetch ?? patched;
}

async function requestJson<T>(
  step: Step,
  url: string,
  init: RequestInit,
): Promise<T> {
  let response: Response;
  try {
    response = await unpatchedFetch()(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new GoogleReviewsError(step, "network error");
  }
  if (!response.ok) {
    throw new GoogleReviewsError(step, "http error", response.status);
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new GoogleReviewsError(step, "invalid json", response.status);
  }
}

/** Every item across a paged list, following `nextPageToken`. */
async function readAllPages<Page extends { nextPageToken?: string }>(
  step: Step,
  url: string,
  init: RequestInit,
): Promise<Page[]> {
  const pages: Page[] = [];
  let pageToken: string | undefined;
  do {
    const page = await requestJson<Page>(
      step,
      withPageToken(url, pageToken),
      init,
    );
    pages.push(page);
    pageToken = page.nextPageToken;
  } while (pageToken && pages.length < MAX_PAGES);
  // A partial list could hide newer reviews or a second location.
  if (pageToken) throw new GoogleReviewsError(step, "too many pages");
  return pages;
}

async function getAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<string> {
  const body = await requestJson<{ access_token?: unknown }>(
    "token",
    TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    },
  );
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new GoogleReviewsError("token", "missing access token");
  }
  return body.access_token;
}

/**
 * The account and location the reviews live under. Explicit env vars win;
 * otherwise list every account and its locations and require exactly one
 * distinct location (the same location can appear under more than one
 * account, e.g. a personal account and a location group).
 */
async function resolveLocation(
  env: Env,
  authHeaders: HeadersInit,
): Promise<{ account: string; location: string }> {
  const accountId = env.GOOGLE_GBP_ACCOUNT_ID?.trim();
  const locationId = env.GOOGLE_GBP_LOCATION_ID?.trim();
  if (accountId && locationId) {
    return {
      account: `accounts/${accountId.replace(/^accounts\//, "")}`,
      location: `locations/${locationId.replace(/^locations\//, "")}`,
    };
  }

  type AccountsPage = { accounts?: { name?: string }[]; nextPageToken?: string };
  type LocationsPage = { locations?: { name?: string }[]; nextPageToken?: string };

  const accountPages = await readAllPages<AccountsPage>(
    "accounts",
    ACCOUNTS_URL,
    { headers: authHeaders },
  );
  const found = new Map<string, string>();
  for (const account of accountPages.flatMap((p) => p.accounts ?? [])) {
    if (!account.name) continue;
    const locationPages = await readAllPages<LocationsPage>(
      "locations",
      LOCATIONS_URL(account.name),
      { headers: authHeaders },
    );
    for (const location of locationPages.flatMap((p) => p.locations ?? [])) {
      if (location.name && !found.has(location.name)) {
        found.set(location.name, account.name);
      }
    }
  }
  if (found.size !== 1) {
    throw new GoogleReviewsError(
      "locations",
      found.size === 0 ? "no locations" : "several locations",
    );
  }
  const [[location, account]] = [...found];
  return { account, location };
}

/**
 * The reviewer's own words. Google adds its translation to reviews written in
 * another language; keep the original.
 */
function originalText(comment: string): string {
  const original = comment.split(/\(Original\)\s*\n/)[1];
  if (original !== undefined) return original;
  return comment.split(/\n\s*\(Translated by Google\)/)[0] ?? comment;
}

const normalizeName = (name: string) =>
  name.trim().replace(/\s+/g, " ").toLowerCase();

const overlayByName = new Map(
  testimonials.map((t) => [normalizeName(t.name), t]),
);

function toTestimonial(review: ApiReview): Testimonial | null {
  const text = originalText(review.comment ?? "").trim();
  if (!text || !review.reviewId) return null;
  const name =
    (!review.reviewer?.isAnonymous && review.reviewer?.displayName?.trim()) ||
    ANONYMOUS_REVIEWER;

  const paragraphs = text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const result: Testimonial = {
    id: review.reviewId,
    name,
    quote: paragraphs.length === 1 ? paragraphs[0]! : paragraphs,
  };

  const curated =
    name === ANONYMOUS_REVIEWER
      ? undefined
      : overlayByName.get(normalizeName(name));
  if (curated?.role) result.role = curated.role;
  if (curated?.company) result.company = curated.company;
  // An excerpt only stands if the reviewer's current words still contain it.
  if (curated?.excerpt && paragraphs.some((p) => p.includes(curated.excerpt!))) {
    result.excerpt = curated.excerpt;
  }

  const rating = STAR_RATINGS[review.starRating ?? ""];
  if (rating) result.rating = rating;
  if (review.createTime && !Number.isNaN(Date.parse(review.createTime))) {
    result.date = review.createTime;
  }
  return result;
}

/** Undated reviews sort last. */
const newestFirstKey = (t: Testimonial) =>
  t.date ? Date.parse(t.date) : Number.NEGATIVE_INFINITY;

async function fetchLiveReviews(
  env: Env,
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<GoogleReviewsResult> {
  const accessToken = await getAccessToken(
    clientId,
    clientSecret,
    refreshToken,
  );
  const authHeaders = { authorization: `Bearer ${accessToken}` };
  const { account, location } = await resolveLocation(env, authHeaders);

  const pages = await readAllPages<ApiReviewsPage>(
    "reviews",
    REVIEWS_URL(account, location),
    { headers: authHeaders },
  );
  const first = pages[0];
  const summary: ReviewSummary | null =
    typeof first?.averageRating === "number" &&
    typeof first.totalReviewCount === "number" &&
    first.totalReviewCount > 0
      ? {
          averageRating: first.averageRating,
          totalReviewCount: first.totalReviewCount,
        }
      : null;
  const withText = pages
    .flatMap((p) => p.reviews ?? [])
    .map(toTestimonial)
    .filter((t): t is Testimonial => t !== null);

  if (withText.length === 0) return fallback("empty");

  const reviews = withText
    .sort((a, b) => newestFirstKey(b) - newestFirstKey(a))
    .slice(0, MAX_LIVE_REVIEWS);
  return { status: "live", reviews, summary };
}

/**
 * Live reviews when the Google Business Profile credentials are set and every
 * call succeeds; otherwise the static list. Missing credentials (Preview,
 * local) fall back quietly; real failures also send a Sentry event that names
 * only the failed step and HTTP status.
 */
export async function loadGoogleReviews(
  env: Env = process.env,
): Promise<GoogleReviewsResult> {
  const clientId = env.GOOGLE_GBP_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_GBP_CLIENT_SECRET?.trim();
  const refreshToken = env.GOOGLE_GBP_REFRESH_TOKEN?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    return fallback("unconfigured");
  }

  try {
    return await fetchLiveReviews(env, clientId, clientSecret, refreshToken);
  } catch (error) {
    const known = error instanceof GoogleReviewsError ? error : null;
    Sentry.captureMessage("Google reviews refresh failed", {
      level: "warning",
      tags: {
        google_reviews_step: known?.step ?? "unknown",
        google_reviews_reason: known?.reason ?? "unexpected error",
        ...(known?.httpStatus
          ? { google_reviews_http_status: String(known.httpStatus) }
          : {}),
      },
    });
    return fallback("failed");
  }
}
