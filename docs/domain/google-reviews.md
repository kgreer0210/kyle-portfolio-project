_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for Google reviews on the homepage._

## Google reviews on the homepage

The homepage carousel shows live Google reviews from the KYGR Solutions
Google Business Profile (a service-area business). `src/app/page.tsx` calls
`loadGoogleReviews()` in `src/lib/googleReviews.ts` on the server and passes
plain review data to `HomeClient` and `Testimonials`; the OAuth client secret,
refresh token, and access token never leave that module.

- The server exchanges `GOOGLE_GBP_REFRESH_TOKEN` for an access token, then
  finds the account and location by listing them (or uses
  `GOOGLE_GBP_ACCOUNT_ID` and `GOOGLE_GBP_LOCATION_ID` when both are set) and
  reads the v4 `accounts/{id}/locations/{id}/reviews` endpoint. Zero or several
  distinct locations count as a failure.
- Shown: reviews with text, newest first, at most 10, with no star filter.
  Rating-only reviews are skipped because there is nothing to quote. Every
  page is read (Google orders by update time, not creation time), and an
  anonymous reviewer shows as "A Google user" with no overlay.
- `src/data/testimonials.ts` is both the fallback list and the overlay: a live
  review whose reviewer name matches an entry (ignoring case and spacing)
  gains that entry's role, company, and excerpt. An excerpt that is no longer a
  verbatim part of the live text is dropped and the full review shows.
- Cards show stars and the month and year (UTC). The header adds "Rated X out
  of 5 across N Google reviews" on live data only. Never imply Google partners
  with, sponsors, or endorses KYGR Solutions LLC.
- `page.tsx` sets `revalidate = 86400`. Missing credentials (Preview, local)
  fall back to the static list quietly. Real failures send a Sentry warning
  tagged with only the step, reason, and HTTP status. A failed background
  refresh throws so Next keeps serving the last good page; the build never
  throws, so a deploy shows the static list if Google is down.
