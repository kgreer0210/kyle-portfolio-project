import { expect, test } from "@playwright/test";

// The Bank document upload page (/bank-upload#<secret>) for a link that no
// longer works: it must render the same "no longer works" page on a phone
// and on a desktop, in WebKit (Safari) as well as Chromium, with no
// marketing chrome, chat widget, or sideways scrolling.

const WIDTHS = [375, 1280];

// A link with no secret, and one whose secret was never made (the API
// answers it like any used, expired or cancelled link).
const CLOSED_LINKS = ["/bank-upload", `/bank-upload#${"x".repeat(43)}`];

for (const width of WIDTHS) {
  for (const link of CLOSED_LINKS) {
    test(`a closed Upload link shows "no longer works" at ${width}px (${link === "/bank-upload" ? "no secret" : "unknown secret"})`, async ({
      page,
    }) => {
      // An unknown secret is answered "closed" without a database here.
      await page.route("**/api/bank-upload/open", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: '{"state":"closed"}' }),
      );
      await page.setViewportSize({ width, height: 900 });
      await page.goto(link);

      const closed = page.getByTestId("bank-upload-closed");
      await expect(closed).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("heading", { name: "This link no longer works" })).toBeVisible();
      await expect(page.getByRole("button", { name: /Chat with my AI/ })).toHaveCount(0);
      await expect(page.locator('input[type="file"]')).toHaveCount(0);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);

      const box = await closed.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);

      // Search engines are told to stay away.
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    });
  }
}

test("an open Upload link greets the client and offers one file", async ({ page }) => {
  await page.route("**/api/bank-upload/open", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: '{"state":"open","firstName":"Jane"}',
    }),
  );
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(`/bank-upload#${"y".repeat(43)}`);

  await expect(page.getByRole("heading", { name: /Hi Jane,/ })).toBeVisible({ timeout: 15_000 });
  const input = page.locator('input[type="file"]');
  await expect(input).toHaveCount(1);
  await expect(input).toHaveAttribute("accept", /application\/pdf/);
  await expect(page.getByRole("button", { name: "Send securely" })).toBeDisabled();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("a temporary failure offers Try again instead of calling the link dead", async ({ page }) => {
  let calls = 0;
  await page.route("**/api/bank-upload/open", (route) => {
    calls += 1;
    return calls === 1
      ? route.fulfill({ status: 500, contentType: "application/json", body: '{"status":"error"}' })
      : route.fulfill({
          status: 200,
          contentType: "application/json",
          body: '{"state":"open","firstName":"Jane"}',
        });
  });
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(`/bank-upload#${"y".repeat(43)}`);

  await expect(page.getByTestId("bank-upload-unavailable")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("bank-upload-closed")).toHaveCount(0);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: /Hi Jane,/ })).toBeVisible();
});

test("opening another Upload link in the same tab checks the new link", async ({ page }) => {
  const first = "a".repeat(43);
  const second = "b".repeat(43);
  await page.route("**/api/bank-upload/open", async (route) => {
    const { token } = route.request().postDataJSON() as { token: string };
    const body =
      token === first ? '{"state":"open","firstName":"Jane"}' : '{"state":"open","firstName":"Sam"}';
    return route.fulfill({ status: 200, contentType: "application/json", body });
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/bank-upload#${first}`);
  await expect(page.getByRole("heading", { name: /Hi Jane,/ })).toBeVisible({ timeout: 15_000 });

  await page.evaluate((secret) => {
    window.location.hash = secret;
  }, second);
  await expect(page.getByRole("heading", { name: /Hi Sam,/ })).toBeVisible();
});
