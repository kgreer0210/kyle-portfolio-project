import { describe, expect, it } from "vitest";
import { scrubBreadcrumb, scrubEvent, scrubSpan, scrubText } from "@/lib/sentryScrub";
import { uploadClaimPrefix } from "@/lib/ticketUploads";

// Synthetic data only.
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1cmwiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZw";
const CLAIM = `${uploadClaimPrefix}c3ludGhldGljLWJvZHk.c3ludGhldGljLXNpZw`;
const URL_ = `https://project.supabase.co/storage/v1/object/upload/sign/ticket-attachments/staging/1-a?token=${JWT}`;

function expectClean(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain("c3ludGhldGlj");
  expect(text).not.toContain("opaque-value");
}

describe("Sentry scrubbing of upload URLs and tokens", () => {
  it.each([
    `PUT ${URL_} failed`,
    `upload failed for object/upload/sign/b/staging/1-a?token=opaque-value`,
    `bad token=opaque-value`,
    `invalid ${JWT}`,
    `claim ${CLAIM} refused`,
  ])("scrubs %s", (text) => expectClean(scrubText(text)));

  it("scrubs breadcrumbs, spans and events", () => {
    expectClean(scrubBreadcrumb({ category: "fetch", data: { url: URL_, method: "PUT" } }));
    expectClean(scrubSpan({ name: `PUT ${URL_}`, attributes: { "url.full": URL_, "url.query": `token=${JWT}` } }));
    expectClean(
      scrubEvent({
        message: `failed ${CLAIM}`,
        extra: { uploadUrl: "opaque-value", uploadToken: "opaque-value", signedUrl: "opaque-value", claim: CLAIM },
      }),
    );
  });

  it("leaves ordinary text alone", () => {
    const text = "Ticket upload route error: storage/v1/object/move";
    expect(scrubText(text)).toBe(text);
  });
});
