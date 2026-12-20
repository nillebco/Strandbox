/**
 * Smoke test of the web app with Chromium's virtual WebAuthn authenticator (PRF) and a fake Google:
 * GIS is replaced by a stub that returns a token, and every Drive REST call is answered by the in-memory FakeDrive.
 */

import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";

const gisStub = (token: string) => `window.google = { accounts: { oauth2: {
  initTokenClient(c) { return { callback: c.callback, requestAccessToken() { setTimeout(() => this.callback({ access_token: "${token}", expires_in: 3600 }), 0); } }; },
  revoke(_t, done) { done(); } } } };`;

async function withAuthenticator(page: Page, hasPrf: boolean) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf,
    },
  });
}

async function mockGoogle(context: BrowserContext, drive: FakeDrive, token = "token-1") {
  await context.route("https://accounts.google.com/gsi/client", (r) => r.fulfill({ contentType: "text/javascript", body: gisStub(token) }));
  await context.route(/^https:\/\/www\.googleapis\.com\//, async (route) => {
    const req = route.request();
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, PATCH, DELETE",
    };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const h = req.headers();
    const res = await drive.fetch(req.url(), {
      method: req.method(),
      headers: { Authorization: h.authorization ?? "", "Content-Type": h["content-type"] ?? "" },
      ...(req.postDataBuffer() ? { body: new Uint8Array(req.postDataBuffer() as Buffer) } : {}),
    });
    await route.fulfill({
      status: res.status,
      headers: { ...cors, "content-type": "application/json" },
      body: Buffer.from(await res.arrayBuffer()),
    });
  });
}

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
  await expect(page.getByLabel("Done: Milk")).toBeChecked();

  // only ciphertext on Drive; the folder is named after the list so people can find it
  const names = [...drive.files.values()].map((f) => f.name);
  expect(names).toContain("Strandbox – Groceries");
  for (const f of drive.files.values()) expect(new TextDecoder().decode(f.data)).not.toMatch(/Milk|Groceries/);
  // the encrypted identity was backed up to the app data folder
  await expect.poll(() => [...drive.files.values()].some((f) => f.appData && f.name === "identity.enc")).toBe(true);

  // lock, then unlock with the passkey
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await page.getByRole("button", { name: /Groceries/ }).click();
  await expect(page.getByRole("button", { name: "Milk", exact: true })).toBeVisible();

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

  const folder = [...drive.files.values()].find((f) => f.name.startsWith("Strandbox – "));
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
  for (const f of drive.files.values()) expect(new TextDecoder().decode(f.data)).not.toMatch(/Book the train|Pack|Weekend/);
  await ctxA.close();
  await ctxB.close();
});

test("offline: the app loads with no network, shows the list from the local store, queues a task and flushes it once back online", async ({
  browser,
}) => {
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
  const folder = [...drive.files.values()].find((f) => f.name.startsWith("Strandbox – "));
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
  await alice.getByRole("button", { name: "Unlock with passkey" }).click();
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

  // back online: the Google token did not survive the reload, so the app asks to reconnect, then flushes
  await ctxA.setOffline(false);
  await expect(alice.getByTestId("sync-state")).toHaveText("Reconnect Google");
  await alice.getByRole("button", { name: "Reconnect Google" }).click();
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
