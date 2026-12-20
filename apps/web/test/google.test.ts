import { DriveOfflineError } from "@strandbox/storage-gdrive";
import { describe, expect, it, vi } from "vitest";
import { readConfig } from "../src/config.js";
import { isNetworkError } from "../src/errors.js";
import { GoogleAuth, GoogleSignInRequired, GoogleTokenServiceUnavailable, type SavedToken } from "../src/google.js";

const cfg = readConfig({ VITE_GOOGLE_CLIENT_ID: "cid" });

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

/** A fake /api/google/*: answers per route, records calls. */
function fakeApi(answer: (route: string, body: Record<string, unknown>) => { status: number; body: unknown } | "throw") {
  const calls: { route: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const f = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const route = String(url).replace("/api/google/", "");
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ route, body, headers: new Headers(init?.headers) });
    const a = answer(route, body);
    if (a === "throw") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
  return { f: f as unknown as typeof fetch, calls };
}

function setup(answer: Parameters<typeof fakeApi>[0], online = true) {
  const api = fakeApi(answer);
  const net = { online };
  const storage = memoryStorage();
  const auth = new GoogleAuth(cfg, {
    fetch: api.f,
    online: () => net.online,
    storage,
    origin: "https://strandbox.app",
    standalone: () => false,
  });
  const saved: (SavedToken | null)[] = [];
  const changes: boolean[] = [];
  auth.onToken = (t) => saved.push(t);
  auth.onChange = (s) => changes.push(s);
  return { auth, api, net, storage, saved, changes };
}

const expired: SavedToken = { token: "old", expiresAt: Date.now() - 1000, refreshToken: "1//r", hint: "alice@example.com" };

describe("Google access in code mode (proposal 0005)", () => {
  it("a restored refresh token means signed in, and an expired access token is refreshed with no popup", async () => {
    const { auth, api, saved } = setup(() => ({ status: 200, body: { access_token: "ya29.new", expires_in: 3599 } }));
    expect(auth.restore(expired)).toBe(true);
    expect(auth.signedIn).toBe(true);
    expect(await auth.getAccessToken()).toBe("ya29.new");
    expect(api.calls.map((c) => c.route)).toEqual(["refresh"]);
    expect(api.calls[0]?.body).toEqual({ refresh_token: "1//r" });
    expect(api.calls[0]?.headers.get("X-Requested-With")).toBe("XmlHttpRequest");
    expect(saved.at(-1)).toMatchObject({ token: "ya29.new", refreshToken: "1//r", hint: "alice@example.com" });
    // the new token is reused until it expires
    expect(await auth.getAccessToken()).toBe("ya29.new");
    expect(api.calls).toHaveLength(1);
  });

  it("concurrent callers share one refresh", async () => {
    const { auth, api } = setup(() => ({ status: 200, body: { access_token: "ya29.new", expires_in: 3599 } }));
    auth.restore(expired);
    expect(await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken({ refresh: true })])).toEqual([
      "ya29.new",
      "ya29.new",
      "ya29.new",
    ]);
    expect(api.calls).toHaveLength(1);
  });

  it("offline: no request at all, and the refresh token stays", async () => {
    const { auth, api } = setup(() => ({ status: 200, body: { access_token: "x", expires_in: 3599 } }), false);
    auth.restore(expired);
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(DriveOfflineError);
    expect(api.calls).toHaveLength(0);
    expect(auth.signedIn).toBe(true);
    expect(auth.snapshot()?.refreshToken).toBe("1//r");
  });

  it("a network failure or a Worker error is not invalid_grant: the refresh token stays and the next call retries", async () => {
    let mode: "throw" | "502" | "ok" = "throw";
    const { auth, api } = setup(() =>
      mode === "throw"
        ? "throw"
        : mode === "502"
          ? { status: 502, body: { error: "upstream_unavailable" } }
          : { status: 200, body: { access_token: "ya29.ok", expires_in: 3599 } },
    );
    auth.restore(expired);
    const e = await auth.getAccessToken().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GoogleTokenServiceUnavailable);
    expect(isNetworkError(e)).toBe(true);
    expect(auth.snapshot()?.refreshToken).toBe("1//r");
    mode = "502";
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(GoogleTokenServiceUnavailable);
    expect(auth.signedIn).toBe(true);
    mode = "ok";
    expect(await auth.getAccessToken()).toBe("ya29.ok");
    expect(api.calls).toHaveLength(3);
  });

  it("invalid_grant drops the refresh token and asks to reconnect, without a popup", async () => {
    const { auth, saved, changes } = setup(() => ({ status: 400, body: { error: "invalid_grant" } }));
    auth.restore(expired);
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(GoogleSignInRequired);
    expect(auth.signedIn).toBe(false);
    expect(changes.at(-1)).toBe(false);
    expect(saved.at(-1)).toEqual({ token: "", expiresAt: 0, hint: "alice@example.com" });
    // and no further request: nothing left to refresh with
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(GoogleSignInRequired);
  });

  it("redirect return: checks the state, exchanges the code with the redirect URI, keeps the refresh token", async () => {
    const { auth, api, storage, saved } = setup(() => ({
      status: 200,
      body: { access_token: "ya29.a", expires_in: 3599, refresh_token: "1//new", scope: "drive" },
    }));
    storage.setItem("strandbox/google-oauth-state", "s1");
    storage.setItem("strandbox/google-oauth-return", "/");
    const back = await auth.completeRedirect(new URLSearchParams("code=4/abc&state=s1&scope=drive"));
    expect(back).toBe("/");
    expect(api.calls[0]).toMatchObject({ route: "token", body: { code: "4/abc", redirect_uri: "https://strandbox.app/auth/google" } });
    expect(auth.signedIn).toBe(true);
    expect(saved.at(-1)).toMatchObject({ token: "ya29.a", refreshToken: "1//new" });
    expect(storage.m.size).toBe(0);
  });

  it("redirect return: a wrong or missing state, or a cancelled consent, is refused with a message and exchanges nothing", async () => {
    const { auth, api, storage } = setup(() => ({ status: 200, body: { access_token: "x", expires_in: 1 } }));
    storage.setItem("strandbox/google-oauth-state", "s1");
    await expect(auth.completeRedirect(new URLSearchParams("code=c&state=other"))).rejects.toThrow(/does not match/);
    // the state is single-use
    await expect(auth.completeRedirect(new URLSearchParams("code=c&state=s1"))).rejects.toThrow(/does not match/);
    storage.setItem("strandbox/google-oauth-state", "s2");
    await expect(auth.completeRedirect(new URLSearchParams("error=access_denied&state=s2"))).rejects.toThrow(/cancelled/);
    expect(api.calls).toHaveLength(0);
  });

  it("a refused exchange is reported", async () => {
    const { auth, storage } = setup(() => ({ status: 400, body: { error: "invalid_grant" } }));
    storage.setItem("strandbox/google-oauth-state", "s");
    await expect(auth.completeRedirect(new URLSearchParams("code=c&state=s"))).rejects.toThrow(/Google sign-in failed \(invalid_grant\)/);
    expect(auth.signedIn).toBe(false);
  });

  it("sign-out revokes the refresh token through the Worker and forgets it", async () => {
    const { auth, api, saved } = setup(() => ({ status: 200, body: { revoked: true } }));
    auth.restore(expired);
    auth.signOut();
    await vi.waitFor(() => expect(api.calls).toHaveLength(1));
    expect(api.calls[0]).toMatchObject({ route: "revoke", body: { token: "1//r" } });
    expect(auth.signedIn).toBe(false);
    expect(saved.at(-1)).toEqual({ token: "", expiresAt: 0, hint: "alice@example.com" });
  });
});
