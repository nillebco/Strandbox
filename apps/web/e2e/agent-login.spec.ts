import { expect, test } from "@playwright/test";
import { FakeDrive } from "@strandbox/storage-gdrive/fake";
import { mockApi, mockGoogle, pickerStub } from "./helpers.js";

test("agent sign-in, dedicated account: full Drive scope, the refresh token and the account shown once, nothing stored", async ({
  page,
  context,
}) => {
  const drive = new FakeDrive();
  drive.addAccount("agent@example.com");
  await mockGoogle(context, drive);
  const api = await mockApi(context, { token: "token-1" });
  await page.goto("/agent-login.html");
  await expect(page.getByRole("heading", { name: "Strandbox agent sign-in" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with the agent's Google account" }).click();
  await expect(page.getByLabel(/Refresh token/)).toHaveValue("refresh-for-popup-code");
  await expect(page.locator("#account")).toHaveText("agent@example.com");
  expect(await page.evaluate(() => (window as unknown as { __gisScope: string }).__gisScope)).toBe("https://www.googleapis.com/auth/drive");
  expect(api.calls.find((c) => c.route === "token")?.body).toEqual({ code: "popup-code", redirect_uri: "postmessage" });
  await expect(page.locator("#folders")).toBeHidden();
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

test("agent sign-in, own account: drive.file only, then the Picker grants the chosen list folders", async ({ page, context }) => {
  const drive = new FakeDrive();
  drive.addAccount("me@example.com");
  await mockGoogle(context, drive);
  await context.route("https://apis.google.com/js/api.js", (r) =>
    r.fulfill({ contentType: "text/javascript", body: pickerStub(["folderAAAAAAAAAA", "folderBBBBBBBBBB"]) }),
  );
  await mockApi(context, { token: "token-1" });
  await page.goto("/agent-login.html?mode=own");
  await page.getByRole("button", { name: "Sign in with your Google account" }).click();
  await expect(page.locator("#folder-list li")).toHaveText(["folderAAAAAAAAAA", "folderBBBBBBBBBB"]);
  await expect(page.getByLabel(/Refresh token/)).toHaveValue("refresh-for-popup-code");
  const seen = await page.evaluate(() => {
    const w = window as unknown as {
      __gisScope: string;
      __gisIncludeGranted: boolean | undefined;
      __picker: { features: string[]; appId: string | null };
    };
    return { scope: w.__gisScope, includeGranted: w.__gisIncludeGranted, picker: w.__picker };
  });
  // a full-Drive grant given earlier to the web app must not come back in the agent's limited token
  expect(seen).toEqual({
    scope: "https://www.googleapis.com/auth/drive.file",
    includeGranted: false,
    picker: { features: ["multi"], appId: "123", fileIds: [] },
  });
});
