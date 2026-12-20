/**
 * Passkeys of an identity on a second device: add one after a recovery unlock, and re-register a passkey whose
 * provider gives this device another PRF output for the same credential (the Proton Pass case). That case is simulated
 * by copying the credential into the second device's virtual authenticator (same id and key pair) and, since Chromium
 * gives no PRF output for an imported credential, by a test-only wrapper of navigator.credentials.get that supplies a
 * fixed PRF output of its own on that device.
 */

import { type Browser, expect, type Page, test } from "@playwright/test";
import type { IdentityFile } from "@strandbox/crypto";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockGoogle, withAuthenticator } from "./helpers.js";

const backup = (drive: FakeDrive): IdentityFile | null => {
  const f = [...drive.files.values()].find((x) => x.appData && x.name === "identity.enc");
  return f ? (JSON.parse(new TextDecoder().decode(f.data)) as IdentityFile) : null;
};
const backupPasskeys = (drive: FakeDrive) => (backup(drive)?.wraps ?? []).filter((w) => w.kind === "prf").map((w) => w.credential_id);

/** Creates the identity, signs in to Google (which backs it up) and returns the recovery phrase. */
async function createIdentity(page: Page, drive: FakeDrive): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "Create identity with a passkey" }).click();
  await expect(page.getByTestId("recovery-phrase").locator("li")).toHaveCount(24);
  const words = (await page.getByTestId("recovery-phrase").locator("li").allTextContents()).map((w) => w.trim()).join(" ");
  await page.getByLabel("I have written down the 24 words").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect.poll(() => backupPasskeys(drive)).toHaveLength(1);
  return words;
}

/** Another browser profile of the same Google account: restores the identity from the app data folder. */
async function secondDevice(browser: Browser, drive: FakeDrive, initScript?: string) {
  const ctx = await browser.newContext();
  await mockGoogle(ctx, drive, "token-1");
  if (initScript) await ctx.addInitScript(initScript);
  const page = await ctx.newPage();
  const auth = await withAuthenticator(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: "Restore from Google Drive" }).click();
  await expect(page.getByRole("heading", { name: "Unlock your identity" })).toBeVisible();
  return { page, auth };
}

async function unlockWithPhrase(page: Page, words: string) {
  await page.getByLabel("Or the 24-word recovery phrase").fill(words);
  await page.getByRole("button", { name: "Unlock with recovery phrase" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
}

/** This device's provider answers with its own PRF output when the authenticator gives none (test only). */
const otherPrfOnThisDevice = `(() => {
  const creds = navigator.credentials;
  const get = creds.get.bind(creds);
  creds.get = async (opts) => {
    const c = await get(opts);
    if (!c) return c;
    const ext = c.getClientExtensionResults();
    if (ext.prf && ext.prf.results && ext.prf.results.first) return c;
    const first = new Uint8Array(32).fill(0x42).buffer;
    return new Proxy(c, {
      get(t, p) {
        if (p === "getClientExtensionResults") return () => ({ ...ext, prf: { results: { first } } });
        const v = Reflect.get(t, p, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  };
})();`;

const passkeyRows = (page: Page) => page.getByTestId("passkeys").locator("li");

test("a second device adds its own passkey after a recovery unlock; the backup merges; a passkey can be removed", async ({
  page,
  context,
  browser,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive, "token-1");
  await withAuthenticator(page, true);
  const words = await createIdentity(page, drive);
  await expect(passkeyRows(page)).toHaveCount(1);
  const [credA] = backupPasskeys(drive);

  // device B: its authenticator does not hold passkey A
  const b = await secondDevice(browser, drive);
  await unlockWithPhrase(b.page, words);
  await expect(passkeyRows(b.page)).toHaveCount(1);
  await b.page.getByRole("button", { name: "Add a passkey on this device" }).click();
  await expect(passkeyRows(b.page)).toHaveCount(2);
  await expect.poll(() => backupPasskeys(drive)).toHaveLength(2);
  const credB = backupPasskeys(drive).find((c) => c !== credA);
  expect(backupPasskeys(drive)[0]).toBe(credA);

  // B unlocks with its own passkey
  await b.page.getByRole("button", { name: "Lock" }).click();
  await b.page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(b.page.getByRole("heading", { name: "Your lists" })).toBeVisible();

  // A still unlocks with passkey A, and learns about passkey B from the backup
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await expect(passkeyRows(page)).toHaveCount(2);

  // A removes passkey B: gone locally and from the backup, and the merge does not bring it back
  await page.getByRole("button", { name: `Remove passkey ${(credB as string).slice(0, 12)}…` }).click();
  await page.getByRole("button", { name: "Confirm removal" }).click();
  await expect(passkeyRows(page)).toHaveCount(1);
  await expect.poll(() => backupPasskeys(drive)).toEqual([credA]);
  // the recovery phrase still unlocks
  await page.getByRole("button", { name: "Lock" }).click();
  await unlockWithPhrase(page, words);
  await expect(passkeyRows(page)).toHaveCount(1);
});

test("same passkey, another PRF output on this device: recovery unlock, re-register, then the passkey unlocks here", async ({
  page,
  context,
  browser,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("alice@example.com");
  await mockGoogle(context, drive, "token-1");
  const a = await withAuthenticator(page, true);
  const words = await createIdentity(page, drive);
  const [credA] = backupPasskeys(drive);

  // device B holds a copy of credential A (same id, same key pair) but its own PRF secret
  const b = await secondDevice(browser, drive, otherPrfOnThisDevice);
  const { credentials } = await a.cdp.send("WebAuthn.getCredentials", { authenticatorId: a.authenticatorId });
  const [credential] = credentials;
  if (credentials.length !== 1 || !credential) throw new Error("one credential expected on device A");
  await b.auth.cdp.send("WebAuthn.addCredential", { authenticatorId: b.auth.authenticatorId, credential });

  await b.page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(b.page.getByRole("alert")).toContainText("did not unlock your identity");
  await unlockWithPhrase(b.page, words);
  await expect(b.page.getByTestId("passkey-offer")).toBeVisible();
  const before = backup(drive)?.wraps.find((w) => w.credential_id === credA)?.ct;
  await b.page.getByRole("button", { name: "Re-register this passkey for this device" }).click();
  await expect(b.page.getByTestId("passkey-offer")).toBeHidden();
  await expect(passkeyRows(b.page)).toHaveCount(1);
  await expect.poll(() => backup(drive)?.wraps.find((w) => w.credential_id === credA)?.ct).not.toBe(before);

  await b.page.getByRole("button", { name: "Lock" }).click();
  await b.page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(b.page.getByRole("heading", { name: "Your lists" })).toBeVisible();
  await expect(b.page.getByTestId("passkey-offer")).toBeHidden();

  // device A keeps its own entry for the same passkey (this device's wrap wins the merge) and still unlocks
  await page.getByRole("button", { name: "Lock" }).click();
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByRole("heading", { name: "Your lists" })).toBeVisible();
});
