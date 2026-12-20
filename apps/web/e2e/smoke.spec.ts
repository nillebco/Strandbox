/**
 * Smoke test of the web app with Chromium's virtual WebAuthn authenticator (PRF) and a fake Google:
 * GIS is replaced by a stub that returns a token, and every Drive REST call is answered by the in-memory FakeDrive.
 */

import { expect, type Page, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, withAuthenticator } from "./helpers.js";

test("create an identity with a passkey, create a list on (fake) Drive, add a task, lock and unlock", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  await withAuthenticator(page, true);
  await page.goto("/");

  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
  const words = (await page.getByTestId("recovery-phrase").locator("li").allTextContents()).map((w) => w.trim());
  expect(words).toHaveLength(24);
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await page.getByLabel("List name").fill("Groceries");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("list-name")).toHaveText("Groceries");
  await page.getByLabel("New task").fill("Milk");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("button", { name: "Milk", exact: true })).toBeVisible();
  await page.getByLabel("Done: Milk").click();
  // completed tasks are hidden by default, behind a small toggle
  await expect(page.getByRole("button", { name: "Milk", exact: true })).toHaveCount(0);
  await expect(page.getByText("All done. Nice work.")).toBeVisible();
  await page.getByRole("button", { name: "Show completed (1)" }).click();
  await expect(page.getByLabel("Done: Milk")).toBeChecked();
  await expect(page.getByRole("button", { name: "Hide completed" })).toBeVisible();

  // only ciphertext on Drive; the folder name shows the list code, not the list name (proposal 0003 § 7)
  const names = [...drive.files.values()].map((f) => f.name);
  const code = (await page.getByTestId("list-code").textContent())?.trim() ?? "";
  expect(code).toMatch(/^Strandbox · [A-Z2-7]{4}-[A-Z2-7]{4}$/);
  expect(names).toContain(code);
  expect(names.join("\n")).not.toContain("Groceries");
  for (const f of drive.files.values()) expect(new TextDecoder().decode(f.data)).not.toMatch(/Milk|Groceries/);
  // the encrypted identity was backed up to the app data folder
  await expect.poll(() => [...drive.files.values()].some((f) => f.appData && f.name === "identity.enc")).toBe(true);

  // lock, then unlock with the passkey
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await page.getByRole("button", { name: /Groceries/ }).click();
  // the choice to show completed tasks is remembered for this list on this device
  await expect(page.getByRole("button", { name: "Milk", exact: true })).toBeVisible();

  // "Remember this device" is on by default: a reload lands in the lists with no passkey prompt, and the Google token
  // kept sealed for its hour needs no new sign-in (proposal 0005)
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);
  // nothing decrypted in localStorage
  expect(await page.evaluate(() => localStorage.length)).toBe(0);

  // Lock forgets the device: the next load asks for the passkey again
  await page.getByRole("button", { name: "Lock" }).click();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);

  // unticked: this unlock is for this page load only
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByLabel("Remember this device").uncheck();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();

  // lock, then unlock with the recovery phrase
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByLabel("Or the 24-word recovery phrase").fill(words.join(" "));
  await page.getByRole("button", { name: "Unlock with recovery phrase" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();

  // a wrong phrase is refused cleanly
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByLabel("Or the 24-word recovery phrase").fill(words.slice().reverse().join(" "));
  await page.getByRole("button", { name: "Unlock with recovery phrase" }).click();
  await expect(page.getByRole("alert")).toContainText(/recovery phrase/);
});

test("without PRF, the app explains why and offers an identity unlocked by the recovery phrase", async ({ page, context }) => {
  await mockGoogle(context, new FakeDrive());
  await withAuthenticator(page, false);
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("prf-missing")).toContainText("does not support the WebAuthn PRF extension");
  await page.getByRole("button", { name: "Create identity without a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
});

async function newIdentity(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
}

test("two Google accounts share a list: invite, open by link, admission by fingerprint, tasks both ways", async ({ browser }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  // Drive hides Bob's address from other users: no attestation of his address, admission by fingerprint (FORMAT.md § 8.5)
  drive.addAccount("bob@example.com", { emailVisible: false });
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await mockGoogle(ctxA, drive, "token-1");
  await mockGoogle(ctxB, drive, "token-2");
  const alice = await ctxA.newPage();
  const bob = await ctxB.newPage();
  await withAuthenticator(alice, true);
  await withAuthenticator(bob, true);

  await newIdentity(alice);
  await alice.getByLabel("List name").fill("Weekend");
  await alice.getByRole("button", { name: "Create" }).click();
  await alice.getByLabel("New task").fill("Book the train");
  await alice.getByRole("button", { name: "Add" }).click();
  await expect(alice.getByRole("button", { name: "Book the train", exact: true })).toBeVisible();
  await alice.getByRole("button", { name: "Members" }).click();
  await alice.getByLabel("Email to invite").fill("bob@example.com");
  await alice.getByRole("button", { name: "Invite" }).click();
  await expect(alice.getByText(/Shared with bob@example.com/)).toBeVisible();
  await expect(alice.getByTestId("invited")).toContainText("bob@example.com");
  // inviting again: no new share, and the app says so
  await alice.getByLabel("Email to invite").fill("bob@example.com");
  await alice.getByRole("button", { name: "Invite" }).click();
  await expect(alice.getByText(/already has access/)).toBeVisible();

  const folder = [...drive.files.values()].find((f) => f.name.startsWith("Strandbox · "));
  if (!folder) throw new Error("no list folder");
  await newIdentity(bob);
  await bob.getByLabel("Folder link").fill(`https://drive.google.com/drive/folders/${folder.id}`);
  await bob.getByRole("button", { name: "Open", exact: true }).click();
  await expect(bob.getByRole("heading", { name: "Waiting for admission" })).toBeVisible();
  const words = (await bob.getByTestId("my-fingerprint").textContent())?.trim() ?? "";
  expect(words.split(" ")).toHaveLength(6);

  // Alice sees Bob pending (within one poll), types the six words Bob read to her
  await expect(alice.getByLabel("Six words of bob@example.com")).toBeVisible({ timeout: 15_000 });
  await alice.getByLabel("Six words of bob@example.com").fill("wrong words here not his own");
  await alice.getByRole("button", { name: "Admit" }).click();
  await expect(alice.locator(".toast")).toContainText("fingerprint mismatch");
  await alice.getByLabel("Six words of bob@example.com").fill(words);
  await alice.getByRole("button", { name: "Admit" }).click();
  await expect(alice.getByText("Admitted.")).toBeVisible();

  // Bob is admitted at his next poll and sees Alice's task; his task reaches Alice
  await expect(bob.getByRole("button", { name: "Book the train", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(bob.getByTestId("list-name")).toHaveText("Weekend");
  await bob.getByLabel("New task").fill("Pack");
  await bob.getByRole("button", { name: "Add" }).click();
  await alice.getByRole("button", { name: "Tasks" }).click();
  await expect(alice.getByRole("button", { name: "Pack", exact: true })).toBeVisible({ timeout: 15_000 });
  // no task, list name or email address in clear on Drive (format v3, docs/proposals/0006)
  for (const f of drive.files.values()) expect(new TextDecoder().decode(f.data)).not.toMatch(/Book the train|Pack|Weekend|@example\.com/);
  // the emails shown come from Drive's access list
  await alice.getByRole("button", { name: "Members" }).click();
  await expect(alice.locator("ul.members").first()).toContainText("bob@example.com", { timeout: 15_000 });
  await ctxA.close();
  await ctxB.close();
});

test("an invitee whose address Drive attests is admitted automatically, and the inviter is told", async ({ browser }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  drive.addAccount("bob@example.com");
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await mockGoogle(ctxA, drive, "token-1");
  await mockGoogle(ctxB, drive, "token-2");
  const alice = await ctxA.newPage();
  const bob = await ctxB.newPage();
  await withAuthenticator(alice, true);
  await withAuthenticator(bob, true);
  await newIdentity(alice);
  await alice.getByLabel("List name").fill("Party");
  await alice.getByRole("button", { name: "Create" }).click();
  await alice.getByLabel("New task").fill("Balloons");
  await alice.getByRole("button", { name: "Add" }).click();
  await alice.getByRole("button", { name: "Members" }).click();
  await alice.getByLabel("Email to invite").fill("bob@example.com");
  await alice.getByRole("button", { name: "Invite" }).click();
  await expect(alice.getByText(/Shared with bob@example.com/)).toBeVisible();
  const folder = [...drive.files.values()].find((f) => f.name.startsWith("Strandbox · "));
  if (!folder) throw new Error("no list folder");
  await newIdentity(bob);
  await bob.getByLabel("Folder link").fill(`https://drive.google.com/drive/folders/${folder.id}`);
  await bob.getByRole("button", { name: "Open", exact: true }).click();
  // no six words: Alice's client admits Bob at its next sync
  await expect(alice.getByTestId("auto-admitted")).toContainText("Admitted automatically: bob@example.com", { timeout: 15_000 });
  await expect(bob.getByRole("button", { name: "Balloons", exact: true })).toBeVisible({ timeout: 15_000 });
  await ctxA.close();
  await ctxB.close();
});

test("offline: the app loads with no network, shows the list from the local store, queues a task and flushes it once back online", async ({
  browser,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  drive.addAccount("bob@example.com", { emailVisible: false });
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  await mockGoogle(ctxA, drive, "token-1");
  await mockGoogle(ctxB, drive, "token-2");
  const alice = await ctxA.newPage();
  const bob = await ctxB.newPage();
  await withAuthenticator(alice, true);
  await withAuthenticator(bob, true);

  // Alice creates a list with a task and shares it with Bob (admission by fingerprint)
  await newIdentity(alice);
  await alice.getByLabel("List name").fill("Cabin");
  await alice.getByRole("button", { name: "Create" }).click();
  await alice.getByLabel("New task").fill("Firewood");
  await alice.getByRole("button", { name: "Add" }).click();
  await expect(alice.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  await alice.getByRole("button", { name: "Members" }).click();
  await alice.getByLabel("Email to invite").fill("bob@example.com");
  await alice.getByRole("button", { name: "Invite" }).click();
  await expect(alice.getByText(/Shared with bob@example.com/)).toBeVisible();
  const folder = [...drive.files.values()].find((f) => f.name.startsWith("Strandbox · "));
  if (!folder) throw new Error("no list folder");
  await newIdentity(bob);
  await bob.getByLabel("Folder link").fill(`https://drive.google.com/drive/folders/${folder.id}`);
  await bob.getByRole("button", { name: "Open", exact: true }).click();
  const words = (await bob.getByTestId("my-fingerprint").textContent())?.trim() ?? "";
  await alice.getByLabel("Six words of bob@example.com").fill(words);
  await alice.getByRole("button", { name: "Admit" }).click();
  await expect(alice.getByText("Admitted.")).toBeVisible({ timeout: 15_000 });
  await expect(bob.getByRole("button", { name: "Firewood", exact: true })).toBeVisible({ timeout: 15_000 });

  // the service worker controls the page once the shell is cached
  await alice.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });

  // offline: reload, unlock, open the list from the local store
  await ctxA.setOffline(true);
  await alice.reload();
  // the page did load with no network (from the service worker), but Playwright's emulation leaves navigator.onLine
  // true in the reloaded document until the network state changes again
  await ctxA.setOffline(false);
  await ctxA.setOffline(true);
  expect(await alice.evaluate(() => navigator.onLine)).toBe(false);
  // the remembered device unlocks silently, with no network (proposal 0005)
  await alice.getByRole("button", { name: /Cabin/ }).click();
  await expect(alice.getByRole("button", { name: "Firewood", exact: true })).toBeVisible();
  await expect(alice.getByTestId("sync-state")).toHaveText("Offline — 0 changes waiting");
  await alice.getByLabel("New task").fill("Matches");
  await alice.getByRole("button", { name: "Add" }).click();
  await expect(alice.getByRole("button", { name: "Matches", exact: true })).toBeVisible();
  await expect(alice.getByTestId("sync-state")).toHaveText("Offline — 1 change waiting");
  await alice.getByRole("button", { name: "Members" }).click();
  await expect(alice.getByTestId("needs-network")).toContainText("Offline");
  await expect(alice.getByRole("button", { name: "Invite" })).toBeDisabled();
  await alice.getByRole("button", { name: "Tasks" }).click();
  const logBefore = [...drive.files.values()].filter((f) => f.name.endsWith(".jsonl")).map((f) => f.data.length);

  // back online: the Google token was kept (sealed) across the reload, so the app flushes without asking to reconnect
  await ctxA.setOffline(false);
  await expect(alice.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  const logAfter = [...drive.files.values()].filter((f) => f.name.endsWith(".jsonl")).map((f) => f.data.length);
  expect(logAfter.reduce((a, b) => a + b, 0)).toBeGreaterThan(logBefore.reduce((a, b) => a + b, 0));
  for (const f of drive.files.values()) expect(new TextDecoder().decode(f.data)).not.toMatch(/Matches|Firewood|Cabin/);
  await expect(bob.getByRole("button", { name: "Matches", exact: true })).toBeVisible({ timeout: 15_000 });
  // the service worker cache holds the app shell only, never a Google response
  const cached = await alice.evaluate(async () => {
    const out: string[] = [];
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(r.url);
    return out;
  });
  expect(cached.length).toBeGreaterThan(2);
  for (const u of cached) expect(new URL(u).origin).toBe("http://localhost:4173");
  await ctxA.close();
  await ctxB.close();
});
