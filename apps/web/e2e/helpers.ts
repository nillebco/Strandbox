/** Shared by the end-to-end tests: Chromium's virtual WebAuthn authenticator (PRF) and a fake Google. */

import type { BrowserContext, CDPSession, Page } from "@playwright/test";
import type { FakeDrive } from "@strandbox/storage-gdrive/fake";

/**
 * Google Identity Services stub: the token model returns `token`; the code model (proposal 0005) answers a popup with
 * the code "popup-code" (or fails to open when `popupFails`), and in redirect UX sends the page to its redirect_uri with
 * the code "redirect-code" and the state, as Google does. `window.__gis` counts the requests of this page load.
 */
export const gisStub = (token: string, opts: { popupFails?: boolean } = {}) => `window.__gis = { token: 0, code: 0 };
window.google = { accounts: { oauth2: {
  initTokenClient(c) { return { callback: c.callback, requestAccessToken() { window.__gis.token++; setTimeout(() => this.callback({ access_token: "${token}", expires_in: 3600 }), 0); } }; },
  initCodeClient(c) { return { requestCode() {
    window.__gis.code++;
    if (c.ux_mode === "redirect") {
      location.assign(c.redirect_uri + "?code=redirect-code&state=" + encodeURIComponent(c.state) + "&scope=drive&authuser=0&prompt=consent");
      return;
    }
    ${opts.popupFails ? 'setTimeout(() => c.error_callback && c.error_callback({ type: "popup_failed_to_open", message: "Failed to open popup window" }), 0);' : 'setTimeout(() => c.callback({ code: "popup-code", scope: "drive" }), 0);'}
  } }; },
  revoke(_t, done) { done(); } } } };`;

/** The Worker's /api/google/* (proposal 0005), mocked. Mutate `state` to change its answers; `calls` records requests. */
export async function mockApi(context: BrowserContext, opts: { token: string; expiresIn?: number; available?: boolean }) {
  const state = { available: opts.available ?? true, expiresIn: opts.expiresIn ?? 3599, refreshError: null as string | null };
  const calls: { route: string; body: Record<string, unknown> }[] = [];
  await context.route("**/api/google/*", async (route) => {
    const req = route.request();
    const name = new URL(req.url()).pathname.replace("/api/google/", "");
    const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
    calls.push({ route: name, body });
    if (req.method() !== "POST" || req.headers()["x-requested-with"] !== "XmlHttpRequest")
      return route.fulfill({ status: 403, json: { error: "missing_header" } });
    if (name === "status")
      return route.fulfill({ json: { available: state.available, client_id: "test-client.apps.googleusercontent.com" } });
    if (name === "token")
      return route.fulfill({
        json: { access_token: opts.token, expires_in: state.expiresIn, refresh_token: `refresh-for-${String(body.code)}`, scope: "drive" },
      });
    if (name === "refresh") {
      if (state.refreshError) return route.fulfill({ status: 400, json: { error: state.refreshError } });
      return route.fulfill({ json: { access_token: opts.token, expires_in: state.expiresIn, scope: "drive" } });
    }
    if (name === "revoke") return route.fulfill({ json: { revoked: true } });
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  return { state, calls, count: (r: string) => calls.filter((c) => c.route === r).length };
}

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

export async function mockGoogle(context: BrowserContext, drive: FakeDrive, token = "token-1", gis: { popupFails?: boolean } = {}) {
  await context.route("https://accounts.google.com/gsi/client", (r) =>
    r.fulfill({ contentType: "text/javascript", body: gisStub(token, gis) }),
  );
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
