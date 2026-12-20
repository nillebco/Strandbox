/**
 * Persistent session (docs/proposals/0005-persistent-session.md): a remembered device unlocks at load with no prompt,
 * Google access comes from the code model through the Worker's /api/google/* (mocked here) and is refreshed with no
 * popup; offline nothing is attempted; an installed web app signs in through the redirect UX.
 */

import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockApi, mockGoogle, withAuthenticator } from "./helpers.js";

/** Requests to the Worker API and to Google's sign-in made by the context, for "nothing was attempted" checks. */
function watchRequests(context: BrowserContext) {
  const seen: string[] = [];
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/") || u.hostname === "accounts.google.com") seen.push(`${r.method()} ${u.origin}${u.pathname}`);
  });
  return seen;
}

const gisCount = (page: Page) => page.evaluate(() => (window as unknown as { __gis?: { token: number; code: number } }).__gis ?? null);

async function createIdentity(page: Page, opts: { remember?: boolean } = {}) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
  await page.getByLabel("I have written down the 24 words").check();
  if (opts.remember === false) await page.getByLabel("Remember this device").uncheck();
  await expect(page.getByLabel("Remember this device")).toBeChecked({ checked: opts.remember !== false });
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
}

test("code model: sign in once, reload lands in the lists with Drive, expired tokens refresh with no popup, invalid_grant asks to reconnect, Lock asks again", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  // access tokens that expire within a second (60 s are taken off for early renewal)
  const api = await mockApi(context, { token: "token-1", expiresIn: 61 });
  await withAuthenticator(page, true);
  await createIdentity(page);

  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  expect(api.calls.find((c) => c.route === "token")?.body).toEqual({ code: "popup-code", redirect_uri: "postmessage" });
  expect(await gisCount(page)).toEqual({ token: 0, code: 1 });

  await page.getByLabel("List name").fill("Groceries");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByLabel("New task").fill("Milk");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });

  // a reload (the next day, as far as the app can tell: the access token is long expired) lands in the lists with
  // Google access: no passkey prompt, no Google popup
  await page.waitForTimeout(1100);
  const refreshesBefore = api.count("refresh");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await page.getByRole("button", { name: /Groceries/ }).click();
  await page.getByLabel("New task").fill("Bread");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  expect(api.count("refresh")).toBeGreaterThan(refreshesBefore);
  // the GIS script was never needed: no popup of any kind
  expect(await gisCount(page)).toBeNull();
  for (const f of drive.files.values()) expect(new TextDecoder().decode(f.data)).not.toMatch(/Milk|Bread/);

  // the refresh token is revoked at Google: the next refresh fails with invalid_grant, the app asks to reconnect
  api.state.refreshError = "invalid_grant";
  await page.waitForTimeout(1100);
  await page.getByLabel("New task").fill("Eggs");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("button", { name: "Reconnect Google" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("sync-state")).toHaveText("Reconnect Google");
  api.state.refreshError = null;
  api.state.expiresIn = 3599;
  await page.getByRole("button", { name: "Reconnect Google" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  expect(api.count("token")).toBe(2);

  // Lock forgets the device; after the passkey unlock Google works again with no popup (refresh token in the vault)
  await page.getByRole("button", { name: "Lock" }).click();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
});

test("offline with a remembered device: silent unlock with zero network, list from the local store, a queued task, no /api call or popup; back online → silent refresh → Synced", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  const api = await mockApi(context, { token: "token-1", expiresIn: 61 });
  await withAuthenticator(page, true);
  await createIdentity(page);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByLabel("List name").fill("Cabin");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByLabel("New task").fill("Firewood");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForTimeout(1100); // the access token is now expired

  const seen = watchRequests(context);
  await context.setOffline(true);
  await page.reload();
  // Playwright leaves navigator.onLine true in a reloaded document until the network state changes again
  await context.setOffline(false);
  await context.setOffline(true);
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
  await page.getByRole("button", { name: /Cabin/ }).click();
  await expect(page.getByRole("button", { name: "Firewood", exact: true })).toBeVisible();
  await expect(page.getByTestId("sync-state")).toHaveText("Offline — 0 changes waiting");
  await page.getByLabel("New task").fill("Matches");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Offline — 1 change waiting");
  await page.waitForTimeout(500);
  expect(seen).toEqual([]);
  expect(await gisCount(page)).toBeNull();
  await expect(page.getByRole("button", { name: "Reconnect Google" })).toHaveCount(0);

  const refreshes = api.count("refresh");
  await context.setOffline(false);
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  expect(api.count("refresh")).toBeGreaterThan(refreshes);
  expect(api.count("token")).toBe(1);
  expect(await gisCount(page)).toBeNull();
  // the service worker cache holds the app shell only: no /api answer, nothing from Google
  const cached = await page.evaluate(async () => {
    const out: string[] = [];
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(r.url);
    return out;
  });
  expect(cached.length).toBeGreaterThan(2);
  for (const u of cached) {
    expect(new URL(u).origin).toBe("http://localhost:4173");
    expect(new URL(u).pathname.startsWith("/api/")).toBe(false);
  }
});

/** An installed web app on iOS: display-mode standalone and navigator.standalone. */
const standalone = `(() => {
  const mm = window.matchMedia.bind(window);
  window.matchMedia = (q) => (q.includes("display-mode: standalone") ? { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false } : mm(q));
  Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
})();`;

test("installed web app (standalone): sign-in goes through the redirect UX, the state is checked, the code exchanged and the URL cleaned", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  const api = await mockApi(context, { token: "token-1" });
  await context.addInitScript(standalone);
  await withAuthenticator(page, true);
  await createIdentity(page);

  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await expect(page).toHaveURL("http://localhost:4173/");
  expect(api.calls.find((c) => c.route === "token")?.body).toEqual({
    code: "redirect-code",
    redirect_uri: "http://localhost:4173/auth/google",
  });
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
  await page.getByLabel("List name").fill("Home");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });

  // a forged or replayed return is refused with a message, exchanges nothing, and leaves the URL clean
  const tokens = api.count("token");
  await page.goto("/auth/google?code=stolen&state=forged");
  await expect(page.getByTestId("auth-error")).toContainText("does not match");
  await expect(page).toHaveURL("http://localhost:4173/");
  expect(api.count("token")).toBe(tokens);
  // a cancelled consent is shown too
  await page.goto("/auth/google?error=access_denied");
  await expect(page.getByTestId("auth-error")).toContainText("cancelled");
});

test("redirect UX without a remembered device, and as the fallback when the popup cannot open", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive, "token-1", { popupFails: true });
  const api = await mockApi(context, { token: "token-1" });
  await withAuthenticator(page, true);
  await createIdentity(page, { remember: false });

  // not standalone, but the popup fails to open: the app goes through the redirect instead of doing nothing
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  // back from Google, not remembered: the code is exchanged, then the passkey unlock, then Drive is there
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);
  expect(api.calls.find((c) => c.route === "token")?.body).toEqual({
    code: "redirect-code",
    redirect_uri: "http://localhost:4173/auth/google",
  });
  await expect(page).toHaveURL("http://localhost:4173/");
});

test("the Worker loses its client secret: a remembered refresh token falls back to the token model instead of blocking, and is kept", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive, "token-1", { tokenExpiresIn: 61 });
  const api = await mockApi(context, { token: "token-1", expiresIn: 61 });
  await withAuthenticator(page, true);
  await createIdentity(page);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();

  // the access token expires, and meanwhile the Worker's secret disappears
  api.state.notConfigured = true;
  await page.waitForTimeout(1100);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  // the identity backup sync tries a refresh at load: 503 not_configured → sign in again, with a discreet note
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("could not be reached")).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await expect(page.getByTestId("token-service-note")).toBeVisible();
  // the token model was used (no code exchange)
  expect(await gisCount(page)).toEqual({ token: 1, code: 0 });

  // the Worker is fixed: the next page load refreshes with the refresh token that was kept, no popup
  api.state.notConfigured = false;
  api.state.expiresIn = 3599;
  const refreshes = api.count("refresh");
  await page.waitForTimeout(1100);
  await page.reload();
  await expect(page.getByText("alice@example.com")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toHaveCount(0);
  await expect(page.getByTestId("token-service-note")).toHaveCount(0);
  expect(api.count("refresh")).toBeGreaterThan(refreshes);
});

test("Sync now says why it cannot run: Reconnect Google (a click signs in) without a Google session, Offline without a network", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive);
  const api = await mockApi(context, { token: "token-1", expiresIn: 61 });
  await withAuthenticator(page, true);
  await createIdentity(page);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByLabel("List name").fill("Groceries");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  await page.getByRole("button", { name: "Sync", exact: true }).click();
  const card = page.locator("section.card").filter({ has: page.getByRole("heading", { name: "Sync", exact: true }) });

  // the Google session ends: the card's button becomes "Reconnect Google", and a click signs in
  api.state.refreshError = "invalid_grant";
  await page.waitForTimeout(1100);
  await expect(page.getByTestId("sync-state")).toHaveText("Reconnect Google", { timeout: 15_000 });
  await expect(card.getByRole("button", { name: "Sync now" })).toHaveCount(0);
  api.state.refreshError = null;
  api.state.expiresIn = 3599;
  await card.getByRole("button", { name: "Reconnect Google" }).click();
  await expect(page.getByTestId("sync-state")).toHaveText("Synced", { timeout: 15_000 });
  await expect(card.getByRole("button", { name: "Sync now" })).toBeEnabled();

  // offline: disabled, and it says so
  await context.setOffline(true);
  await expect(card.getByRole("button", { name: "Offline" })).toBeDisabled();
  await context.setOffline(false);
  await expect(card.getByRole("button", { name: "Sync now" })).toBeEnabled({ timeout: 15_000 });
});
