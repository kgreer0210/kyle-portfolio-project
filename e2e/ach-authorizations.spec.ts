import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";

// The Bank documents tab and Overview's list for a signed-in admin, against
// a real local Supabase (Chromium and WebKit): pair a client's file with
// the signed form, at phone and desktop widths. Skipped unless the
// environment points at a local stack; it never runs against a real
// project. See "Tests" in docs/domain/bank-documents.md.

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const local = /^http:\/\/(127\.0\.0\.1|localhost):/.test(url) && serviceKey !== "" && anonKey !== "";

test.skip(!local, "needs a local Supabase");

const pdf = { name: "acct 123456789.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\ntest") };

async function seedClient(name: string): Promise<string> {
  const admin = createClient(url, serviceKey);
  const { data, error } = await admin
    .from("organizations")
    .insert({ name, slug: crypto.randomUUID(), primary_contact_name: "Jane Doe" })
    .select("id")
    .single();
  if (error) throw error;
  return data.id;
}

async function signInAsAdmin(page: Page, origin: string) {
  const admin = createClient(url, serviceKey);
  const email = `admin-${crypto.randomUUID()}@kygr.test`;
  const password = crypto.randomUUID();
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  const saved = await admin.from("profiles").upsert({ id: data.user.id, email, role: "admin" });
  if (saved.error) throw saved.error;

  const cookies = new Map<string, string>();
  const session = createServerClient(url, anonKey, {
    cookies: {
      getAll: () => [],
      setAll: (all) => all.forEach(({ name, value }) => cookies.set(name, value)),
    },
  });
  const signedIn = await session.auth.signInWithPassword({ email, password });
  if (signedIn.error) throw signedIn.error;
  await page.context().addCookies([...cookies].map(([name, value]) => ({ name, value, url: origin })));
}

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

for (const width of [375, 1280]) {
  test(`pairs the client's file with the signed form at ${width}px`, async ({ page, browser, baseURL }) => {
    const clientName = `Pairco ${crypto.randomUUID().slice(0, 8)}`;
    const organizationId = await seedClient(clientName);
    await signInAsAdmin(page, baseURL!);
    await page.setViewportSize({ width, height: 900 });
    const tab = `/admin/clients/${organizationId}?tab=bank-documents`;

    await page.goto(tab);
    await page.getByRole("button", { name: "Start ACH authorization" }).click();
    const card = page.getByTestId("ach-authorization");
    await expect(card).toHaveCount(1);
    await expectNoSidewaysScroll(page);

    // The client sends their file through the link made inside the card.
    await card.getByRole("button", { name: "Create upload link" }).click();
    const link = await card.getByLabel("Upload link").inputValue();
    await expectNoSidewaysScroll(page);
    const client = await browser.newPage();
    await client.goto(`${baseURL}/bank-upload${new URL(link).hash}`);
    await client.locator('input[type="file"]').setInputFiles(pdf);
    await client.getByRole("button", { name: "Send securely" }).click();
    await expect(client.locator('input[type="file"]')).toHaveCount(0, { timeout: 15_000 });
    await client.close();

    // Overview says what is still missing, and leads back to the tab.
    await page.goto("/admin");
    const missing = page.getByTestId("incomplete-ach-authorizations").getByRole("link", { name: clientName });
    await expect(missing).toContainText("Signed form missing");
    await expectNoSidewaysScroll(page);
    await missing.click();

    // Kyle adds the signed form: complete, and off the Overview list.
    const form = card.getByRole("region", { name: "Signed form" });
    await form.locator('input[type="file"]').setInputFiles(pdf);
    await form.getByRole("button", { name: "Upload", exact: true }).click();
    await expect(card.getByText("Complete")).toBeVisible({ timeout: 15_000 });
    await expect(form.getByText(/signed ACH authorization/)).toBeVisible();
    await expect(page.getByText("123456789")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Remove" })).toHaveCount(0);
    await expectNoSidewaysScroll(page);

    const download = page.waitForEvent("download");
    await form.getByRole("link", { name: "Download" }).click();
    // WebKit on Linux turns the name's spaces into underscores.
    expect((await download).suggestedFilename()).toMatch(/signed[ _]ACH[ _]authorization/);

    await card.getByLabel("Set Revocation date").fill("2026-12-01");
    await card.getByRole("button", { name: "Save date" }).click();
    await expect(card.getByText("Dec 1, 2028")).toBeVisible();

    // A wrong file is deleted after the Robins warning, and its slot reopens.
    await form.getByRole("button", { name: "Delete file" }).click();
    await expect(form.getByRole("alertdialog")).toContainText("Robins requires keeping this until Dec 1, 2028");
    await form.getByRole("button", { name: "Delete anyway" }).click();
    await expect(form.locator('input[type="file"]')).toHaveCount(1);
    await expect(card.getByText(/Signed form: file deleted/)).toBeVisible();

    await page.goto("/admin");
    await expect(page.getByRole("link", { name: clientName })).toHaveCount(0);
  });
}
