/** Shared by the end-to-end tests: Chromium's virtual WebAuthn authenticator (PRF) and a fake Google. */

import type { BrowserContext, CDPSession, Page } from "@playwright/test";
import type { FakeDrive } from "@strandbox/storage-gdrive/fake";

export const gisStub = (token: string) => `window.google = { accounts: { oauth2: {
  initTokenClient(c) { return { callback: c.callback, requestAccessToken() { setTimeout(() => this.callback({ access_token: "${token}", expires_in: 3600 }), 0); } }; },
  revoke(_t, done) { done(); } } } };`;

/** A virtual WebAuthn authenticator for the page; returns the CDP session and its id (to read or add credentials). */
export async function withAuthenticator(page: Page, hasPrf: boolean): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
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
  return { cdp, authenticatorId };
}

export async function mockGoogle(context: BrowserContext, drive: FakeDrive, token = "token-1") {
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
