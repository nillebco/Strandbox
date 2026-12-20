/**
 * The web app with only the drive.file scope (docs/proposals/0008-drive-file-scope.md): shared lists are reached
 * through the Google Picker (the fake Drive grants what the Picker stub picks), a pasted link opens the Picker narrowed
 * to that folder, and a known list Drive no longer gives the app offers "Grant access to this list".
 */

import { expect, type Page, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, pickerStub, withAuthenticator } from "./helpers.js";

async function newIdentity(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
}

const pickedIds = (page: Page) =>
  page.evaluate(() => (window as unknown as { __picker?: { fileIds: string[] } }).__picker?.fileIds ?? null);

test("drive.file: a pasted link opens the Picker narrowed to that folder; one selection grants access and the list opens", async ({
  browser,
}) => {
  // Alice's client only sees Bob's writes through the periodic full sync (the fake's change feed hides them, V6d)
  test.setTimeout(150_000);
  const drive = new FakeDrive();
  const alice = drive.addAccount("alice@example.com");
  const bob = drive.addAccount("bob@example.com");
  drive.useFileScope(alice);
  drive.useFileScope(bob);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await mockGoogle(ctxA, drive, "token-1");
  await mockGoogle(ctxB, drive, "token-2");
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await withAuthenticator(a, true);
  await withAuthenticator(b, true);

  await newIdentity(a);
  await a.getByLabel("List name").fill("Weekend");
  await a.getByRole("button", { name: "Create" }).click();
  await a.getByLabel("New task").fill("Book the train");
  await a.getByRole("button", { name: "Add" }).click();
  await a.getByRole("button", { name: "Members" }).click();
  await a.getByLabel("Email to invite").fill("bob@example.com");
  await a.getByRole("button", { name: "Invite" }).click();
  await expect(a.getByText(/Shared with bob@example.com/)).toBeVisible();
  const folder = [...drive.files.values()].find((f) => f.name.startsWith("Strandbox – "));
  if (!folder) throw new Error("no list folder");

  await newIdentity(b);
  await expect(b.getByText("Google asks you to confirm the folder")).toBeVisible();
  await b.getByLabel("Folder link").fill(`https://drive.google.com/drive/folders/${folder.id}?usp=sharing`);
  await b.getByRole("button", { name: "Open", exact: true }).click();
  await expect(b.getByRole("heading", { name: "Waiting for admission" })).toBeVisible();
  // Alice's client admits Bob automatically (invited, Drive attests his address) at its next full sync; his page then
  // shows her task
  await expect(b.getByRole("button", { name: "Book the train", exact: true })).toBeVisible({ timeout: 45_000 });
  expect(await pickedIds(b)).toEqual([folder.id]);
  // and Alice, who never picked her own folder, reads what Bob writes in it (V6c), within the polling interval
  await b.getByLabel("New task").fill("Pack");
  await b.getByRole("button", { name: "Add" }).click();
  await a.getByRole("button", { name: "Tasks" }).click();
  await expect(a.getByRole("button", { name: "Pack", exact: true })).toBeVisible({ timeout: 45_000 });
  await ctxA.close();
  await ctxB.close();
});

test("drive.file: a cancelled Picker opens nothing and says why", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.useFileScope(drive.addAccount("bob@example.com"));
  await mockGoogle(context, drive, "token-1");
  await context.route("https://apis.google.com/js/api.js", (r) =>
    r.fulfill({ contentType: "text/javascript", body: pickerStub([], { cancel: true }) }),
  );
  await withAuthenticator(page, true);
  await newIdentity(page);
  await page.getByLabel("Folder link").fill("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz012345");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("select the folder in Google Drive's window");
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
});

test("a list known on this device that Drive stops giving the app (scope narrowed to drive.file) offers Grant access", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  const alice = drive.addAccount("alice@example.com");
  const bob = drive.addAccount("bob@example.com");
  await mockGoogle(context, drive, "token-2");
  await withAuthenticator(page, true);
  // Alice's list, shared with Bob; Bob opened it by link with a full-drive token (before proposal 0008)
  const { GDriveAdapter } = await import("@strandbox/storage-gdrive");
  const { ListEngine } = await import("@strandbox/core");
  const { generateDevice, generateIdentity } = await import("@strandbox/crypto");
  const { TASKS_APP, createTask } = await import("@strandbox/tasks");
  const A = new GDriveAdapter({ getAccessToken: async () => alice.token, fetch: drive.fetch });
  const meA = { identity: await generateIdentity(), device: generateDevice() };
  const LA = await ListEngine.create(A, meA, TASKS_APP, "Weekend");
  await LA.transact((doc) => {
    createTask(doc, { title: "Book the train" });
  });
  await LA.invite("bob@example.com");

  await newIdentity(page);
  await page.getByLabel("Folder link").fill(`https://drive.google.com/drive/folders/${LA.folder.id}`);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Waiting for admission" })).toBeVisible();
  await LA.sync();
  expect(await LA.admitPending()).toHaveLength(1);
  await expect(page.getByRole("button", { name: "Book the train", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Lists" }).click();

  // Bob's new token only has drive.file, and he never picked this folder: Drive answers 404 for it
  drive.useFileScope(bob);
  await page.getByRole("button", { name: /Weekend/ }).click();
  await expect(page.getByTestId("grant-access")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Book the train", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Grant access to this list" }).click();
  await expect(page.getByTestId("grant-access")).toHaveCount(0, { timeout: 15_000 });
  expect(await pickedIds(page)).toEqual([LA.folder.id]);
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  // the narrowed token is not full drive: the Sync tab offers the same grant
  await page.getByRole("button", { name: "Sync" }).click();
  await expect(page.getByRole("button", { name: "Grant access to this list" })).toBeVisible();
});
