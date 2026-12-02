import { describe, expect, it } from "vitest";
import { isAllowedFormOrigin } from "../formOrigin";

const URL_PROD = "https://www.kygrsolutions.com/api/sms-consent";
const URL_PREVIEW = "https://preview-abc.vercel.app/api/sms-consent";

function headers(values: Record<string, string>) {
  return new Headers(values);
}

describe("isAllowedFormOrigin", () => {
  it.each([
    ["the site Origin", { origin: "https://www.kygrsolutions.com" }, URL_PROD],
    ["the apex Origin", { origin: "https://kygrsolutions.com" }, URL_PROD],
    ["the request's own host (previews)", { origin: "https://preview-abc.vercel.app" }, URL_PREVIEW],
    ["a same-origin Sec-Fetch-Site", { "sec-fetch-site": "same-origin" }, URL_PROD],
    ["a site Referer", { referer: "https://www.kygrsolutions.com/sms" }, URL_PROD],
    ["no browser headers at all", {}, URL_PROD],
  ])("allows %s", (_label, values, url) => {
    expect(isAllowedFormOrigin(headers(values), url)).toBe(true);
  });

  it.each([
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["a null Origin", { origin: "null" }],
    ["a lookalike host", { origin: "https://www.kygrsolutions.com.evil.example" }],
    ["a foreign Origin with a site Referer", { origin: "https://evil.example", referer: "https://www.kygrsolutions.com/sms" }],
    ["a cross-site Sec-Fetch-Site", { "sec-fetch-site": "cross-site" }],
    ["a same-site Sec-Fetch-Site without Referer", { "sec-fetch-site": "same-site" }],
    ["a foreign Referer", { referer: "https://evil.example/page" }],
  ])("rejects %s", (_label, values) => {
    expect(isAllowedFormOrigin(headers(values), URL_PROD)).toBe(false);
  });
});
