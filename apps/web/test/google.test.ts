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

/** Identity Services stub for the token model (and the code model): records requests, answers at once. */
function fakeGis(scope = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata") {
  const seen = { token: 0, code: 0 };
  const ns = {
    accounts: {
      oauth2: {
        initTokenClient: (c: { callback: (r: unknown) => void }) => {
          const client = {
            callback: c.callback,
            requestAccessToken() {
              seen.token++;
              client.callback({ access_token: "ya29.hourly", expires_in: 3599, scope });
            },
          };
          return client;
        },
        initCodeClient: (c: { callback: (r: unknown) => void }) => ({
          requestCode() {
            seen.code++;
            c.callback({ code: "4/popup", scope });
          },
        }),
        revoke: (_t: string, done: () => void) => done(),
      },
    },
    picker: null,
  };
  return { gis: async () => ns as never, seen };
}

function setupWithGis(answer: Parameters<typeof fakeApi>[0]) {
  const api = fakeApi(answer);
  const g = fakeGis();
  const auth = new GoogleAuth(cfg, {
    fetch: api.f,
    online: () => true,
    storage: memoryStorage(),
    origin: "https://strandbox.app",
    standalone: () => false,
    gis: g.gis,
  });
  const saved: (SavedToken | null)[] = [];
  auth.onToken = (t) => saved.push(t);
  return { auth, api, g, saved };
}

describe("Worker without its client secret (proposal 0008)", () => {
  it("refresh answering 503 not_configured: token model for this page load, the refresh token is kept, a note is flagged", async () => {
    const { auth, api, g, saved } = setupWithGis((route) =>
      route === "refresh" ? { status: 503, body: { error: "not_configured" } } : { status: 200, body: { available: false } },
    );
    auth.restore(expired);
    expect(auth.degraded).toBe(false);
    // not "the token service could not be reached" forever: a reconnect is asked for
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(GoogleSignInRequired);
    expect(auth.degraded).toBe(true);
    expect(auth.signedIn).toBe(false);
    expect(saved.at(-1)?.refreshToken).toBe("1//r");
    // the reconnect (a user gesture) uses the token model, with no further Worker call
    const before = api.calls.length;
    await auth.signIn("");
    expect(g.seen).toEqual({ token: 1, code: 0 });
    expect(api.calls.length).toBe(before);
    expect(auth.signedIn).toBe(true);
    expect(await auth.getAccessToken()).toBe("ya29.hourly");
    // kept for the next page load, when the Worker may be back
    expect(saved.at(-1)).toMatchObject({ token: "ya29.hourly", refreshToken: "1//r" });
  });

  it("a code exchange answering 503 not_configured switches the next sign-in to the token model", async () => {
    const { auth, g } = setupWithGis((route) =>
      route === "status" ? { status: 200, body: { available: true } } : { status: 503, body: { error: "not_configured" } },
    );
    await expect(auth.signIn("")).rejects.toThrow(/token service is unavailable/);
    expect(auth.degraded).toBe(true);
    await auth.signIn("");
    expect(g.seen).toEqual({ token: 1, code: 1 });
    expect(auth.signedIn).toBe(true);
  });

  it("status answering available: false flags the note (token model)", async () => {
    const { auth, g } = setupWithGis(() => ({ status: 200, body: { available: false } }));
    await auth.signIn("");
    expect(g.seen.token).toBe(1);
    expect(auth.degraded).toBe(true);
  });
});

describe("granted scopes (proposal 0008)", () => {
  const FULL = "https://www.googleapis.com/auth/drive";
  const FILE = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata";

  it("an old refresh token granted full drive keeps working and is recognised; a refresh's scope is kept", async () => {
    const { auth, saved } = setup(() => ({ status: 200, body: { access_token: "ya29.n", expires_in: 3599, scope: `${FULL} ${FILE}` } }));
    auth.restore(expired);
    expect(auth.fullDrive).toBe(false); // unknown until Google says
    expect(await auth.getAccessToken()).toBe("ya29.n");
    expect(auth.fullDrive).toBe(true);
    expect(saved.at(-1)?.scope).toBe(`${FULL} ${FILE}`);
  });

  it("a drive.file token is not full drive, and the scope survives a restore", async () => {
    const { auth } = setup(() => ({ status: 200, body: { access_token: "ya29.n", expires_in: 3599, scope: FILE } }));
    auth.restore(expired);
    await auth.getAccessToken();
    expect(auth.fullDrive).toBe(false);
    const again = setup(() => ({ status: 500, body: {} }));
    again.auth.restore({ token: "t", expiresAt: Date.now() + 60_000, scope: `${FILE} ${FULL}` });
    expect(again.auth.fullDrive).toBe(true);
  });

  it("the token model records the scope Google approved", async () => {
    const { auth } = setupWithGis(() => ({ status: 200, body: { available: false } }));
    await auth.signIn("");
    expect(auth.snapshot()?.scope).toBe(FILE);
    expect(auth.fullDrive).toBe(false);
  });
});
