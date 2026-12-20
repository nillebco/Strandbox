/** Actions that wait on Google Drive show it: busy label on the button that started them, progress, then an outcome. */

import { expect, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, withAuthenticator } from "./helpers.js";

test("slow Drive calls: pending buttons, optimistic tasks, progress bar and outcome toasts", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  // registered last, so it runs first: holds every Drive call while `slow` is set, then lets the fake answer
  let slow = false;
  await context.route(/^https:\/\/www\.googleapis\.com\//, async (route) => {
    if (slow && route.request().method() !== "OPTIONS") await new Promise((r) => setTimeout(r, 1500));
    await route.fallback();
  });
  await withAuthenticator(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();

  slow = true;
  await page.getByLabel("List name").fill("Slow list");
  await page.getByRole("button", { name: "Create" }).click();
  const creating = page.getByRole("button", { name: "Creating…" });
  await expect(creating).toBeVisible();
  await expect(creating).toBeDisabled();
  await expect(creating).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("list-name")).toHaveText("Slow list", { timeout: 30_000 });

  // a task shows at once (local first) while the upload is still running
  await page.getByLabel("New task").fill("Instant");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("button", { name: "Instant", exact: true })).toBeVisible({ timeout: 1000 });
  await expect(page.getByTestId("sync-state")).toHaveText("Syncing…");
  await expect(page.getByRole("progressbar", { name: "Syncing" })).toBeVisible();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 30_000 });
  await expect(page.getByRole("progressbar", { name: "Syncing" })).toHaveCount(0);

  await page.getByRole("button", { name: "Members" }).click();
  await page.getByLabel("Email to invite").fill("bob@example.com");
  await page.getByRole("button", { name: "Invite" }).click();
  const inviting = page.getByRole("button", { name: "Inviting…" });
  await expect(inviting).toBeVisible();
  await expect(inviting).toBeDisabled();
  await expect(page.locator(".toast")).toContainText("Shared with bob@example.com", { timeout: 30_000 });

  await page.getByRole("button", { name: "Sync", exact: true }).click();
  await page.getByRole("button", { name: "Sync now" }).click();
  const syncing = page.getByRole("button", { name: "Syncing…" });
  await expect(syncing).toBeVisible();
  await expect(syncing).toBeDisabled();
  await expect(page.getByRole("status").filter({ hasText: "Sync finished." })).toBeVisible({ timeout: 30_000 });
});
