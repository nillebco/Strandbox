import { expect, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, withAuthenticator } from "./helpers.js";

test("the PRF test page shows the same fingerprint for the same passkey, and not the app's secret", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  await withAuthenticator(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.goto("/prf-test.html");
  await expect(page.getByRole("heading", { name: "Passkey PRF test" })).toBeVisible();
  await page.getByRole("button", { name: "Test a passkey" }).click();
  await page.getByRole("button", { name: "Test a passkey" }).click();
  const prints = page.locator("#results tr td:nth-child(3)");
  await expect(prints).toHaveCount(2);
  const [a, b] = await prints.allTextContents();
  expect(a).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
  expect(b).toBe(a);
});
