/**
 * The list's Drive folder, easy to find: a neutral folder name with the list code (shown in the header, the list
 * cards, Members and Sync), a copyable link in Members and Sync, and old folder names renamed by the owner's client.
 */
import { expect, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, withAuthenticator } from "./helpers.js";

for (const viewport of [
  { name: "desktop", size: { width: 1280, height: 800 } },
  { name: "mobile", size: { width: 390, height: 844 } },
]) {
  test(`folder link and list code on ${viewport.name}`, async ({ page, context }) => {
    await page.setViewportSize(viewport.size);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const drive = new FakeDrive();
    drive.addAccount("alice@example.com");
    await mockGoogle(context, drive);
    await withAuthenticator(page, true);
    await page.goto("/");
    await page.getByRole("button", { name: "Create identity with a passkey" }).click();
    await page.getByLabel("I have written down the 24 words").check();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Sign in with Google" }).click();
    await page.getByLabel("List name").fill("Groceries");
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByTestId("list-name")).toHaveText("Groceries");

    const label = (await page.getByTestId("list-code").textContent())?.trim() ?? "";
    expect(label).toMatch(/^Strandbox · [A-Z2-7]{4}-[A-Z2-7]{4}$/);
    const folder = [...drive.files.values()].find((f) => f.name === label);
    if (!folder) throw new Error("no folder named with the list code");
    const link = `https://drive.google.com/drive/folders/${folder.id}`;

    // Members: a Share link card at the top, with Copy (toast) and Open in Drive
    await page.getByRole("button", { name: "Members" }).click();
    const share = page.getByTestId("members-folder-link");
    await expect(share).toBeVisible();
    await expect(share).toContainText(`Folder on Google Drive: ${label}`);
    await expect(share.getByLabel("Drive folder link")).toHaveValue(link);
    await expect(share.getByRole("link", { name: "Open in Drive" })).toHaveAttribute("href", link);
    await expect(share.getByRole("button", { name: "Copy link" })).toBeInViewport();
    await share.getByRole("button", { name: "Copy link" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Link copied." })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
    // the invite card keeps its own "copy link"
    await expect(page.getByRole("button", { name: "copy link", exact: true })).toBeVisible();

    // Sync: the same folder row
    await page.getByRole("button", { name: "Sync", exact: true }).click();
    const sync = page.getByTestId("sync-folder-link");
    await expect(sync).toContainText(label);
    await expect(sync.getByRole("link", { name: "Open in Drive" })).toHaveAttribute("href", link);

    // the list card shows the code too
    await page.getByRole("button", { name: "Lists" }).click();
    await expect(page.getByTestId("list-card-code")).toHaveText(label.replace("Strandbox · ", ""));
  });
}

test("the owner's client renames a folder still named after the list, never a name the user chose", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  await withAuthenticator(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  for (const n of ["Groceries", "Chores"]) {
    await page.getByLabel("List name").fill(n);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByTestId("list-name")).toHaveText(n);
    await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
    await page.getByRole("button", { name: "Lists" }).click();
  }
  const folders = [...drive.files.values()].filter((f) => f.name.startsWith("Strandbox · "));
  expect(folders).toHaveLength(2);
  const [groceries, chores] = folders as [(typeof folders)[0], (typeof folders)[0]];
  const groceriesLabel = groceries.name;
  // as an earlier version named them / as the user renamed one in Drive
  groceries.name = "Strandbox – Groceries";
  chores.name = "Our chores";
  await page.reload();
  for (const n of ["Groceries", "Chores"]) {
    await page.getByRole("button", { name: new RegExp(n) }).click();
    await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
    await page.getByRole("button", { name: "Lists" }).click();
  }
  await expect.poll(() => groceries.name).toBe(groceriesLabel);
  expect(chores.name).toBe("Our chores");
});
