/** Screenshots of the main screens (mobile light and dark, desktop) with a fake Google; see playwright.shots.config.ts. */

import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, withAuthenticator } from "../e2e/helpers.js";

const OUT = process.env.SHOTS_DIR ?? join(import.meta.dirname, "../../../docs/screenshots");
const VARIANTS = [
  { name: "mobile-light", width: 390, height: 844, scheme: "light" },
  { name: "mobile-dark", width: 390, height: 844, scheme: "dark" },
  { name: "desktop", width: 1280, height: 800, scheme: "light" },
] as const;

async function shoot(page: Page, screen: string) {
  for (const v of VARIANTS) {
    await page.setViewportSize({ width: v.width, height: v.height });
    await page.emulateMedia({ colorScheme: v.scheme, reducedMotion: "reduce" });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(OUT, `${screen}-${v.name}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

async function addTasks(page: Page, titles: string[]) {
  for (const t of titles) {
    await page.getByLabel("New task").fill(t);
    await page.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("button", { name: t, exact: true })).toBeVisible();
  }
}

test("screens", async ({ browser }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice.martin@example.com");
  // Bob hides his address from other users: Alice admits him with the six words (the screenshot of that step)
  drive.addAccount("bob@example.com", { emailVisible: false });
  const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const ctxB = await browser.newContext();
  await mockGoogle(ctxA, drive, "token-1");
  await mockGoogle(ctxB, drive, "token-2");
  const page = await ctxA.newPage();
  const bob = await ctxB.newPage();
  await withAuthenticator(page, true);
  await withAuthenticator(bob, true);

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Create identity with a passkey" })).toBeVisible();
  await shoot(page, "welcome");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
  await shoot(page, "recovery-phrase");
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await shoot(page, "lists-signed-out");
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice.martin@example.com")).toBeVisible();

  await page.getByLabel("List name").fill("Groceries");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("list-name")).toHaveText("Groceries");
  await expect(page.getByText("Nothing to do").first()).toBeVisible();
  await shoot(page, "tasks-empty");
  await addTasks(page, ["Oat milk", "Sourdough bread", "Apples"]);
  await page.getByRole("button", { name: "Lists" }).click();

  await page.getByLabel("List name").fill("Weekend in the Alps");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("list-name")).toHaveText("Weekend in the Alps");
  await addTasks(page, ["Book the train", "Pack hiking boots", "Check the weather", "Buy snacks", "Charge the camera"]);
  await page.getByLabel("Done: Book the train").click();
  await page.getByLabel("Done: Buy snacks").click();
  const day = (n: number) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const details = async (title: string, due: string | null, priority: string | null, notes: string | null) => {
    await page.getByRole("button", { name: title, exact: true }).click();
    if (due) await page.getByLabel("Due date").fill(due);
    if (priority) await page.getByLabel("Priority").selectOption(priority);
    if (notes) await page.getByLabel("Notes").fill(notes);
  };
  await details("Pack hiking boots", day(1), "High", "And the rain jacket");
  await shoot(page, "task-edit");
  await page.getByRole("button", { name: "Close" }).click();
  await details("Check the weather", day(0), "Medium", null);
  await page.getByRole("button", { name: "Close" }).click();
  await details("Charge the camera", day(4), null, null);
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  await shoot(page, "tasks");

  await page.getByRole("button", { name: "Members" }).click();
  await page.getByLabel("Email to invite").fill("bob@example.com");
  await page.getByRole("button", { name: "Invite" }).click();
  await expect(page.getByText(/Shared with bob@example.com/)).toBeVisible();
  const code = (await page.getByTestId("list-code").textContent())?.trim();
  const folder = [...drive.files.values()].find((f) => f.name === code);
  if (!folder) throw new Error("no list folder");
  await bob.goto("/");
  await bob.getByRole("button", { name: "Create identity with a passkey" }).click();
  await bob.getByLabel("I have written down the 24 words").check();
  await bob.getByRole("button", { name: "Continue" }).click();
  await bob.getByRole("button", { name: "Sign in with Google" }).click();
  await bob.getByLabel("Folder link").fill(`https://drive.google.com/drive/folders/${folder.id}`);
  await bob.getByRole("button", { name: "Open", exact: true }).click();
  await expect(bob.getByRole("heading", { name: "Waiting for admission" })).toBeVisible();
  await bob.setViewportSize({ width: 390, height: 844 });
  await bob.screenshot({ path: join(OUT, "waiting-mobile-light.png") });
  await expect(page.getByLabel("Six words of bob@example.com")).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(8500); // let the toast go
  await shoot(page, "members");

  await page.getByRole("button", { name: "Sync" }).click();
  await shoot(page, "sync");
  await page.getByRole("button", { name: "Lists" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await shoot(page, "lists");
  await page.getByRole("button", { name: "Lock" }).click();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await shoot(page, "unlock");
  await ctxA.close();
  await ctxB.close();
});
