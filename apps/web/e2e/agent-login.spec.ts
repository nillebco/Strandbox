import { expect, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockApi, mockGoogle } from "./helpers.js";

test("the agent sign-in page shows the refresh token and the connected account once, and stores nothing", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("agent@example.com");
  await mockGoogle(context, drive);
  const api = await mockApi(context, { token: "token-1" });
  await page.goto("/agent-login.html");
  await expect(page.getByRole("heading", { name: "Strandbox agent sign-in" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with the agent's Google account" }).click();
  await expect(page.getByLabel(/Refresh token/)).toHaveValue("refresh-for-popup-code");
  await expect(page.locator("#account")).toHaveText("agent@example.com");
  expect(api.calls.find((c) => c.route === "token")?.body).toEqual({ code: "popup-code", redirect_uri: "postmessage" });
  const stored = await page.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    cookie: document.cookie,
    dbs: (await indexedDB.databases()).length,
  }));
  expect(stored).toEqual({ local: 0, session: 0, cookie: "", dbs: 0 });
  await page.getByRole("button", { name: "Clear from this page" }).click();
  await expect(page.locator("#result")).toBeHidden();
});

test("the agent sign-in page says so when the server cannot sign in", async ({ page, context }) => {
  await mockApi(context, { token: "token-1", available: false });
  await page.goto("/agent-login.html");
  await expect(page.getByRole("alert")).toHaveText(/not available/);
  await expect(page.getByRole("button", { name: "Sign in with the agent's Google account" })).toBeDisabled();
});
