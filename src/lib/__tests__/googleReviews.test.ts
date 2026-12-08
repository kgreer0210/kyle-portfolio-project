import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captureMessage = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureMessage }));

import { loadGoogleReviews } from "../googleReviews";
import { testimonials } from "../../data/testimonials";

const ENV = {
  GOOGLE_GBP_CLIENT_ID: "client-id",
  GOOGLE_GBP_CLIENT_SECRET: "client-secret",
  GOOGLE_GBP_REFRESH_TOKEN: "refresh-token",
};

const fetchMock = vi.fn<typeof fetch>();

type GoogleReview = {
  reviewId: string;
  reviewer: { displayName?: string; isAnonymous?: boolean };
  starRating: string;
  comment?: string;
  createTime: string;
};

const review = (
  id: string,
  name: string,
  createTime: string,
  comment?: string,
  starRating = "FIVE",
): GoogleReview => ({
  reviewId: id,
  reviewer: { displayName: name },
  starRating,
  comment,
  createTime,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

type FakeGoogleOptions = {
  accounts?: { name: string }[];
  locations?: Record<string, { name: string }[]>;
  reviews?: GoogleReview[];
  averageRating?: number;
  totalReviewCount?: number;
  fail?: Partial<Record<"token" | "accounts" | "locations" | "reviews", number>>;
};

/** A stand-in for the four Google endpoints the module talks to. */
function fakeGoogle({
  accounts = [{ name: "accounts/111" }],
  locations = { "accounts/111": [{ name: "locations/222" }] },
  reviews = [],
  averageRating = 5,
  totalReviewCount = reviews.length,
  fail = {},
}: FakeGoogleOptions = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") {
      if (fail.token) return json({ error: "invalid_grant" }, fail.token);
      return json({ access_token: "access-token", expires_in: 3599 });
    }
    if (url.hostname === "mybusinessaccountmanagement.googleapis.com") {
      if (fail.accounts) return json({}, fail.accounts);
      return json({ accounts });
    }
    if (url.hostname === "mybusinessbusinessinformation.googleapis.com") {
      if (fail.locations) return json({}, fail.locations);
      const account = url.pathname.replace(/^\/v1\//, "").replace(/\/locations$/, "");
      return json({ locations: locations[account] ?? [] });
    }
    if (url.hostname === "mybusiness.googleapis.com") {
      if (fail.reviews) return json({}, fail.reviews);
      return json({ reviews, averageRating, totalReviewCount });
    }
    throw new Error(`unexpected request ${url}`);
  });
}

const requestedUrls = () =>
  fetchMock.mock.calls.map(([input]) => String(input));

beforeEach(() => {
  fetchMock.mockReset();
  captureMessage.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("loadGoogleReviews", () => {
  it("falls back to the static reviews without calling Google or Sentry when unconfigured", async () => {
    const result = await loadGoogleReviews({});
    expect(result).toEqual({
      status: "unconfigured",
      reviews: testimonials,
      summary: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("exchanges the refresh token, discovers the one location, and returns its reviews", async () => {
    fakeGoogle({
      reviews: [
        review("r1", "Pat Client", "2026-03-04T15:00:00Z", "Kyle built exactly what I needed."),
      ],
      averageRating: 4.9,
      totalReviewCount: 7,
    });

    const result = await loadGoogleReviews(ENV);

    expect(result).toEqual({
      status: "live",
      reviews: [
        {
          id: "r1",
          name: "Pat Client",
          quote: "Kyle built exactly what I needed.",
          rating: 5,
          date: "2026-03-04T15:00:00Z",
        },
      ],
      summary: { averageRating: 4.9, totalReviewCount: 7 },
    });
    expect(requestedUrls()).toContain(
      "https://mybusiness.googleapis.com/v4/accounts/111/locations/222/reviews?pageSize=50",
    );
    const [, tokenInit] = fetchMock.mock.calls[0]!;
    expect(tokenInit?.method).toBe("POST");
    expect(String(tokenInit?.body)).toContain("grant_type=refresh_token");
    expect(String(tokenInit?.body)).toContain("refresh_token=refresh-token");
    const reviewsCall = fetchMock.mock.calls.find(([input]) =>
      String(input).startsWith("https://mybusiness.googleapis.com/"),
    )!;
    expect(new Headers(reviewsCall[1]?.headers).get("authorization")).toBe(
      "Bearer access-token",
    );
    expect(JSON.stringify(result)).not.toMatch(/access-token|refresh-token|client-secret/);
  });

  it("shows only reviews with text, newest first, capped at ten, whatever the rating", async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      review(
        `r${i}`,
        `Client ${i}`,
        `2026-01-${String(i + 1).padStart(2, "0")}T12:00:00Z`,
        `Review ${i}`,
        i === 11 ? "TWO" : "FIVE",
      ),
    );
    fakeGoogle({
      reviews: [
        ...many,
        review("blank", "Rating Only", "2026-02-01T12:00:00Z", "   "),
        review("none", "No Comment", "2026-02-02T12:00:00Z"),
      ],
    });

    const result = await loadGoogleReviews(ENV);

    expect(result.status).toBe("live");
    expect(result.reviews.map((r) => r.id)).toEqual([
      "r11", "r10", "r9", "r8", "r7", "r6", "r5", "r4", "r3", "r2",
    ]);
    expect(result.reviews[0]?.rating).toBe(2);
    expect(result.summary).toEqual({ averageRating: 5, totalReviewCount: 14 });
  });

  it("adds curated role, company, and excerpt by reviewer name, ignoring case and spacing", async () => {
    const lisaFull =
      "I had an excellent experience working with Kyle Greer at KYGR Solutions on the development of my website. Kyle was great.";
    fakeGoogle({
      reviews: [
        review("lisa", "  lisa   rodriguez DUNN ", "2025-06-01T00:00:00Z", `${lisaFull}\n\nSecond paragraph.`),
        review("dexter", "Dexter Gordy", "2025-05-01T00:00:00Z", "Short and sweet."),
        review("lexi", "Alexis Baker", "2025-04-01T00:00:00Z", "She edited her review since the excerpt was picked."),
      ],
    });

    const { reviews } = await loadGoogleReviews(ENV);
    const [lisa, dexter, lexi] = reviews;

    expect(lisa).toMatchObject({
      name: "lisa   rodriguez DUNN",
      role: "Realtor",
      company: "Lisa Dunn Real Estate",
      quote: [lisaFull, "Second paragraph."],
      excerpt:
        "I had an excellent experience working with Kyle Greer at KYGR Solutions on the development of my website.",
    });
    expect(dexter).toMatchObject({ role: "Realtor", company: "Dexter Gordy Realtor" });
    expect(dexter?.excerpt).toBeUndefined();
    // The stored excerpt is no longer in her words, so the full text shows.
    expect(lexi).toMatchObject({ role: "Owner", company: "Lexi's Fresh Slate Cleanings" });
    expect(lexi?.excerpt).toBeUndefined();
  });

  it("leaves reviewers outside the overlay with just their name, rating, and date", async () => {
    fakeGoogle({
      reviews: [review("new", "Brand New", "2026-11-30T00:00:00Z", "Great work.", "FOUR")],
    });
    const { reviews } = await loadGoogleReviews(ENV);
    expect(reviews).toEqual([
      { id: "new", name: "Brand New", quote: "Great work.", rating: 4, date: "2026-11-30T00:00:00Z" },
    ]);
  });

  it("keeps the reviewer's original words when Google added a translation", async () => {
    fakeGoogle({
      reviews: [
        review("t1", "Ana", "2026-01-01T00:00:00Z", "(Translated by Google) Excellent work\n\n(Original)\nExcelente trabajo"),
        review("t2", "Luis", "2026-01-02T00:00:00Z", "Muy bueno\n\n(Translated by Google)\nVery good"),
      ],
    });
    const { reviews } = await loadGoogleReviews(ENV);
    expect(reviews.map((r) => r.quote)).toEqual(["Muy bueno", "Excelente trabajo"]);
  });

  it("uses the account and location env vars instead of discovering them", async () => {
    fakeGoogle({ reviews: [review("r1", "Pat", "2026-01-01T00:00:00Z", "Nice.")] });
    const result = await loadGoogleReviews({
      ...ENV,
      GOOGLE_GBP_ACCOUNT_ID: "999",
      GOOGLE_GBP_LOCATION_ID: "locations/888",
    });
    expect(result.status).toBe("live");
    expect(requestedUrls()).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://mybusiness.googleapis.com/v4/accounts/999/locations/888/reviews?pageSize=50",
    ]);
  });

  it("treats the same location under two accounts as one", async () => {
    fakeGoogle({
      accounts: [{ name: "accounts/111" }, { name: "accounts/333" }],
      locations: {
        "accounts/111": [{ name: "locations/222" }],
        "accounts/333": [{ name: "locations/222" }],
      },
      reviews: [review("r1", "Pat", "2026-01-01T00:00:00Z", "Nice.")],
    });
    expect((await loadGoogleReviews(ENV)).status).toBe("live");
  });

  it.each([
    ["no locations", { locations: {} }],
    [
      "several locations",
      { locations: { "accounts/111": [{ name: "locations/1" }, { name: "locations/2" }] } },
    ],
  ])("falls back and reports when discovery finds %s", async (reason, options) => {
    fakeGoogle(options);
    const result = await loadGoogleReviews(ENV);
    expect(result).toEqual({ status: "failed", reviews: testimonials, summary: null });
    expect(captureMessage).toHaveBeenCalledWith("Google reviews refresh failed", {
      level: "warning",
      tags: { google_reviews_step: "locations", google_reviews_reason: reason },
    });
  });

  it.each(["token", "accounts", "locations", "reviews"] as const)(
    "falls back and reports only the step and status when the %s call fails",
    async (step) => {
      fakeGoogle({ fail: { [step]: 401 } });
      const result = await loadGoogleReviews(ENV);
      expect(result).toEqual({ status: "failed", reviews: testimonials, summary: null });
      expect(captureMessage).toHaveBeenCalledTimes(1);
      const [, context] = captureMessage.mock.calls[0]!;
      expect(context).toEqual({
        level: "warning",
        tags: {
          google_reviews_step: step,
          google_reviews_reason: "http error",
          google_reviews_http_status: "401",
        },
      });
      expect(JSON.stringify(captureMessage.mock.calls)).not.toMatch(
        /access-token|refresh-token|client-secret|invalid_grant/,
      );
    },
  );

  it("falls back and reports when Google is unreachable", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const result = await loadGoogleReviews(ENV);
    expect(result.status).toBe("failed");
    expect(captureMessage.mock.calls[0]?.[1]).toEqual({
      level: "warning",
      tags: { google_reviews_step: "token", google_reviews_reason: "network error" },
    });
  });

  it("falls back quietly when the profile has no reviews with text", async () => {
    fakeGoogle({
      reviews: [review("r1", "Rating Only", "2026-01-01T00:00:00Z")],
      totalReviewCount: 1,
    });
    const result = await loadGoogleReviews(ENV);
    expect(result).toEqual({ status: "empty", reviews: testimonials, summary: null });
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("reads every page so a newer review on a later page still makes the ten", async () => {
    let page = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return json({ access_token: "access-token" });
      page++;
      return json({
        // Google orders by update time: ten recently edited older reviews first.
        reviews:
          page === 1
            ? Array.from({ length: 10 }, (_, i) =>
                review(`old${i}`, `Old ${i}`, `2024-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`, "Older."),
              )
            : [review("newest", "Pat", "2026-11-01T00:00:00Z", "Found on page two.")],
        averageRating: 5,
        totalReviewCount: 11,
        nextPageToken: page === 1 ? "next page" : undefined,
      });
    });
    const result = await loadGoogleReviews({
      ...ENV,
      GOOGLE_GBP_ACCOUNT_ID: "1",
      GOOGLE_GBP_LOCATION_ID: "2",
    });
    expect(result.reviews[0]?.id).toBe("newest");
    expect(result.reviews).toHaveLength(10);
    expect(requestedUrls().at(-1)).toBe(
      "https://mybusiness.googleapis.com/v4/accounts/1/locations/2/reviews?pageSize=50&pageToken=next%20page",
    );
  });

  it("follows pages of accounts and locations during discovery", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const token = url.searchParams.get("pageToken");
      if (url.hostname === "oauth2.googleapis.com") return json({ access_token: "access-token" });
      if (url.hostname === "mybusinessaccountmanagement.googleapis.com") {
        return token
          ? json({ accounts: [{ name: "accounts/2" }] })
          : json({ accounts: [{ name: "accounts/1" }], nextPageToken: "acc" });
      }
      if (url.hostname === "mybusinessbusinessinformation.googleapis.com") {
        if (url.pathname.includes("accounts/1")) return json({ locations: [] });
        return token
          ? json({ locations: [{ name: "locations/9" }] })
          : json({ locations: [], nextPageToken: "loc" });
      }
      return json({
        reviews: [review("r1", "Pat", "2026-01-01T00:00:00Z", "Nice.")],
        averageRating: 5,
        totalReviewCount: 1,
      });
    });
    const result = await loadGoogleReviews(ENV);
    expect(result.status).toBe("live");
    expect(requestedUrls().at(-1)).toBe(
      "https://mybusiness.googleapis.com/v4/accounts/2/locations/9/reviews?pageSize=50",
    );
  });

  it("keeps a text review from an anonymous reviewer without matching the overlay", async () => {
    fakeGoogle({
      reviews: [
        {
          reviewId: "anon",
          reviewer: { isAnonymous: true } as GoogleReview["reviewer"],
          starRating: "FIVE",
          comment: "Great experience.",
          createTime: "2026-01-01T00:00:00Z",
        },
      ],
    });
    const { status, reviews } = await loadGoogleReviews(ENV);
    expect(status).toBe("live");
    expect(reviews).toEqual([
      { id: "anon", name: "A Google user", quote: "Great experience.", rating: 5, date: "2026-01-01T00:00:00Z" },
    ]);
  });

  it("hides the name and overlay when Google marks the reviewer anonymous", async () => {
    fakeGoogle({
      reviews: [
        {
          reviewId: "anon",
          reviewer: { displayName: "Dexter Gordy", isAnonymous: true },
          starRating: "FIVE",
          comment: "Great experience.",
          createTime: "2026-01-01T00:00:00Z",
        },
      ],
    });
    const { reviews } = await loadGoogleReviews(ENV);
    expect(reviews[0]).toEqual({
      id: "anon",
      name: "A Google user",
      quote: "Great experience.",
      rating: 5,
      date: "2026-01-01T00:00:00Z",
    });
  });

  it("sorts reviews without a usable date after dated ones", async () => {
    fakeGoogle({
      reviews: [
        review("older", "A", "2025-01-01T00:00:00Z", "Older."),
        review("undated", "B", "not a date", "Undated."),
        review("newer", "C", "2026-01-01T00:00:00Z", "Newer."),
      ],
    });
    const { reviews } = await loadGoogleReviews(ENV);
    expect(reviews.map((r) => r.id)).toEqual(["newer", "older", "undated"]);
  });

  it("reads past twenty pages when Google keeps returning new page tokens", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return json({ access_token: "access-token" });
      const page = Number(url.searchParams.get("pageToken") ?? "0");
      return json({
        reviews: [review(`r${page}`, "Pat", `2026-01-01T00:${String(page).padStart(2, "0")}:00Z`, "Nice.")],
        nextPageToken: page < 24 ? String(page + 1) : undefined,
      });
    });
    const result = await loadGoogleReviews({
      ...ENV,
      GOOGLE_GBP_ACCOUNT_ID: "1",
      GOOGLE_GBP_LOCATION_ID: "2",
    });
    expect(result.status).toBe("live");
    expect(result.reviews[0]?.id).toBe("r24");
  });

  it("reports a failure instead of looping when Google repeats a page token", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return json({ access_token: "access-token" });
      return json({
        reviews: [review("r1", "Pat", "2026-01-01T00:00:00Z", "Nice.")],
        nextPageToken: "more",
      });
    });
    const result = await loadGoogleReviews({
      ...ENV,
      GOOGLE_GBP_ACCOUNT_ID: "1",
      GOOGLE_GBP_LOCATION_ID: "2",
    });
    expect(result.status).toBe("failed");
    expect(captureMessage.mock.calls[0]?.[1]).toEqual({
      level: "warning",
      tags: { google_reviews_step: "reviews", google_reviews_reason: "repeated page token" },
    });
  });

  it("calls Google through the unpatched fetch so nothing lands in the Next data cache", async () => {
    const original = vi.fn<typeof fetch>();
    fakeGoogle({ reviews: [review("r1", "Pat", "2026-01-01T00:00:00Z", "Nice.")] });
    original.mockImplementation(fetchMock.getMockImplementation()!);
    const patched = Object.assign(vi.fn<typeof fetch>(), { _nextOriginalFetch: original });
    vi.stubGlobal("fetch", patched);

    const result = await loadGoogleReviews(ENV);

    expect(result.status).toBe("live");
    expect(patched).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalled();
  });

  it("leaves text alone when the translation markers are not Google's pair", async () => {
    fakeGoogle({
      reviews: [
        review("r1", "Pat", "2026-01-02T00:00:00Z", "First take.\n(Original)\nLater update."),
        review("r2", "Sam", "2026-01-01T00:00:00Z", "(Translated by Google) Very good (Original) Muy bueno"),
      ],
    });
    const { reviews } = await loadGoogleReviews(ENV);
    expect(reviews.map((r) => r.quote)).toEqual([
      ["First take.", "(Original)", "Later update."],
      "Muy bueno",
    ]);
  });
});
