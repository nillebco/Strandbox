/**
 * Google sign-in and Google Picker, loaded from Google's script URLs. No token is ever logged.
 *
 * Two ways to get Drive access tokens (docs/proposals/0005-persistent-session.md):
 * - **code mode**: Identity Services code model (https://developers.google.com/identity/oauth2/web/guides/use-code-model,
 *   https://developers.google.com/identity/oauth2/web/reference/js-reference). The code goes to the Worker
 *   (`/api/google/token`), which exchanges it with the client secret for an access token and a refresh token
 *   (https://developers.google.com/identity/protocols/oauth2/web-server); later access tokens come from
 *   `/api/google/refresh` with no popup. Popup UX by default; redirect UX (`/auth/google`, random `state` kept in
 *   sessionStorage) for an installed iOS web app, where the popup cannot work, and whenever the popup fails to open.
 * - **token mode** (fallback without the Worker): token model, a new token every hour
 *   (https://developers.google.com/identity/oauth2/web/guides/use-token-model).
 * Picker: https://developers.google.com/workspace/drive/picker/guides/overview
 */

import { b64, randomBytes } from "@strandbox/crypto";
import { DriveOfflineError } from "@strandbox/storage-gdrive";
import { type AppConfig, DRIVE_FULL_SCOPE } from "./config.js";

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  /** "A space-delimited list of scopes that are approved by the user" (GIS reference). */
  scope?: string;
  error?: string;
  error_description?: string;
}
interface CodeResponse {
  code?: string;
  scope?: string;
  state?: string;
  error?: string;
  error_description?: string;
}
type GisError = { type?: string; message?: string };
interface TokenClient {
  callback: (r: TokenResponse) => void;
  error_callback?: (e: GisError) => void;
  requestAccessToken(o?: { prompt?: string; hint?: string }): void;
}
interface CodeClient {
  requestCode(): void;
}
interface GoogleNs {
  accounts: {
    oauth2: {
      initTokenClient(c: {
        client_id: string;
        scope: string;
        callback: (r: TokenResponse) => void;
        error_callback?: (e: GisError) => void;
      }): TokenClient;
      initCodeClient(c: {
        client_id: string;
        scope: string;
        ux_mode: "popup" | "redirect";
        callback?: (r: CodeResponse) => void;
        error_callback?: (e: GisError) => void;
        redirect_uri?: string;
        state?: string;
        login_hint?: string;
        select_account?: boolean;
        /** Default true: Google adds back every scope granted earlier (https://developers.google.com/identity/oauth2/web/reference/js-reference#CodeClientConfig). */
        include_granted_scopes?: boolean;
      }): CodeClient;
      revoke(token: string, done: () => void): void;
    };
  };
  // biome-ignore lint/suspicious/noExplicitAny: the Picker API has no bundled types
  picker: any;
}
declare global {
  interface Window {
    google?: GoogleNs;
    gapi?: { load(lib: string, cb: { callback: () => void; onerror: () => void } | (() => void)): void };
  }
}

const loaded = new Map<string, Promise<void>>();
export function loadScript(src: string): Promise<void> {
  let p = loaded.get(src);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        loaded.delete(src);
        reject(new Error(`Could not load ${new URL(src).host}: check the connection and try again.`));
      };
      document.head.appendChild(s);
    });
    loaded.set(src, p);
  }
  return p;
}

export class GoogleSignInRequired extends Error {
  constructor() {
    super("Google session expired: reconnect to Google Drive.");
    this.name = "GoogleSignInRequired";
  }
}

/** The Worker could not be reached or failed (5xx): the refresh token is kept and the refresh is retried later. */
export class GoogleTokenServiceUnavailable extends Error {
  constructor() {
    super("The Google token service could not be reached. Check the connection and try again.");
    this.name = "GoogleTokenServiceUnavailable";
  }
}

/** Google access kept sealed in the vault: the access token for the rest of its hour, the refresh token, the account. */
export interface SavedToken {
  token: string;
  expiresAt: number;
  hint?: string;
  refreshToken?: string;
  /** The scopes Google granted (space-separated), when it said (proposal 0008). */
  scope?: string;
}

/** Where Google sends the user back in redirect UX (an authorized redirect URI of the OAuth client). */
export const REDIRECT_PATH = "/auth/google";
const STATE_KEY = "strandbox/google-oauth-state";
const RETURN_KEY = "strandbox/google-oauth-return";
/** Google answers meaning "this refresh token (or client) will never work again": drop it, ask to reconnect. */
const DEAD_GRANT = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

/** An installed web app (Home Screen on iOS): the GIS popup cannot open or report back there, so use the redirect UX. */
export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

export interface GoogleAuthDeps {
  fetch?: typeof fetch;
  /** Whether to use the redirect UX right away (default: an installed web app, see isStandalone). */
  standalone?: () => boolean;
  online?: () => boolean;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  origin?: string;
  /** Loads Google Identity Services (tests inject a stub). */
  gis?: () => Promise<GoogleNs>;
}

/** The Worker runs but has no client secret (`/api/google/*` → 503 `not_configured`): the code model cannot work. */
const notConfigured = (r: { status: number; body: { error?: string } }) => r.status === 503 && r.body.error === "not_configured";

export class GoogleAuth {
  private tokenClient: TokenClient | null = null;
  private token: string | null = null;
  private expiresAt = 0;
  private hint: string | undefined;
  private refreshToken: string | undefined;
  /** The scopes Google granted, from the last token, exchange or refresh response; null when unknown. */
  private granted: string | null = null;
  private refreshing: Promise<string> | null = null;
  private mode: "code" | "token" | null;
  /**
   * The Worker answered that it cannot exchange or refresh (no client secret, proposal 0008): token model for this
   * page load. The refresh token is kept (sealed) for the next page load.
   */
  private workerDown = false;
  private readonly doFetch: typeof fetch;
  /** Called when Google access was obtained or lost (for the UI). */
  onChange: (signedIn: boolean) => void = () => {};
  /** Called with the state to keep (sealed) after every change, or null when there is nothing to keep. */
  onToken: (t: SavedToken | null) => void = () => {};

  constructor(
    private readonly cfg: AppConfig,
    private readonly deps: GoogleAuthDeps = {},
  ) {
    this.mode = cfg.authMode === "auto" ? null : cfg.authMode;
    this.doFetch = deps.fetch ?? ((i, o) => fetch(i, o));
  }

  /** Drive is usable without a prompt: a live access token, or a refresh token to get one. */
  get signedIn(): boolean {
    return (this.token !== null && Date.now() < this.expiresAt) || (this.refreshToken !== undefined && !this.workerDown);
  }

  /**
   * The granted scopes include the restricted full `drive` scope (a grant from before proposal 0008, or kept by
   * `include_granted_scopes`). False when unknown: the app then behaves as with `drive.file` only.
   */
  get fullDrive(): boolean {
    return this.granted?.split(/\s+/).includes(DRIVE_FULL_SCOPE) ?? false;
  }

  /** Google's token service (the Worker) is unavailable: one-hour tokens, Google may ask again every hour. */
  get degraded(): boolean {
    return this.workerDown;
  }

  /** Code mode is impossible for this page load: use the token model, keep the refresh token for later. */
  private fallBackToTokenModel() {
    this.workerDown = true;
    this.mode = "token";
  }

  private get origin() {
    return this.deps.origin ?? location.origin;
  }
  private get online() {
    return this.deps.online ? this.deps.online() : navigator.onLine;
  }
  private get storage() {
    return this.deps.storage ?? sessionStorage;
  }

  snapshot(): SavedToken | null {
    if (!this.token && !this.refreshToken && !this.hint) return null;
    const live = this.token !== null && Date.now() < this.expiresAt;
    return {
      token: live ? (this.token as string) : "",
      expiresAt: live ? this.expiresAt : 0,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.refreshToken ? { refreshToken: this.refreshToken } : {}),
      ...(this.granted ? { scope: this.granted } : {}),
    };
  }
  private changed() {
    this.onToken(this.snapshot());
    this.onChange(this.signedIn);
  }

  private async api<T>(route: string, body: unknown): Promise<{ status: number; body: T & { error?: string } }> {
    let res: Response;
    try {
      res = await this.doFetch(`/api/google/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XmlHttpRequest" },
        body: JSON.stringify(body),
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch {
      throw new GoogleTokenServiceUnavailable();
    }
    let parsed: T & { error?: string };
    try {
      parsed = (await res.json()) as T & { error?: string };
    } catch {
      throw new GoogleTokenServiceUnavailable();
    }
    return { status: res.status, body: parsed };
  }

  /** Code mode when the Worker is configured (asked once per page load, only when a sign-in needs it). */
  private async resolveMode(): Promise<"code" | "token"> {
    if (this.mode) return this.mode;
    try {
      const r = await this.api<{ available?: boolean }>("status", {});
      this.mode = r.status === 200 && r.body.available === true ? "code" : "token";
      // a Worker that answers but cannot exchange codes (no secret): worth a note, unlike a local dev server without a Worker
      if (this.mode === "token" && (r.status === 200 || notConfigured(r))) {
        this.workerDown = true;
        this.onChange(this.signedIn);
      }
    } catch {
      // no Worker answer (local `vite dev`/`preview`, or a network failure): the token model works without it
      return "token";
    }
    return this.mode;
  }

  private setAccess(accessToken: string, expiresIn: unknown, scope?: unknown) {
    this.token = accessToken;
    // a refresh may omit the scope: keep what the grant said
    if (typeof scope === "string" && scope) this.granted = scope;
    // renew a minute early
    this.expiresAt = Date.now() + (Number(expiresIn ?? 3600) - 60) * 1000;
  }

  private async gis(): Promise<GoogleNs> {
    if (this.deps.gis) return this.deps.gis();
    if (!this.cfg.clientId) throw new Error("VITE_GOOGLE_CLIENT_ID is not configured.");
    await loadScript("https://accounts.google.com/gsi/client");
    const g = window.google;
    if (!g) throw new Error("Google Identity Services did not load.");
    return g;
  }

  /**
   * Asks Google for access. Must be called from a user gesture. In code mode on an installed web app (or when the
   * popup cannot open) the page navigates to Google and this promise never settles; `completeRedirect` finishes.
   */
  async signIn(prompt: "" | "consent" | "select_account" = ""): Promise<void> {
    if ((await this.resolveMode()) === "token") return this.signInWithTokenModel(prompt);
    if (this.deps.standalone ? this.deps.standalone() : isStandalone()) return this.redirectToGoogle(prompt);
    const g = await this.gis();
    let code: CodeResponse;
    try {
      code = await new Promise<CodeResponse>((resolve, reject) => {
        g.accounts.oauth2
          .initCodeClient({
            client_id: this.cfg.clientId,
            scope: this.cfg.scopes.join(" "),
            include_granted_scopes: false,
            ux_mode: "popup",
            callback: resolve,
            error_callback: (e) => reject(Object.assign(new Error(e.message ?? "Google sign-in was cancelled."), { gisType: e.type })),
            select_account: prompt === "select_account",
            ...(this.hint ? { login_hint: this.hint } : {}),
          })
          .requestCode();
      });
    } catch (e) {
      // a popup that cannot open (blocked, or an environment without popups): go through the redirect UX instead
      if ((e as { gisType?: string }).gisType === "popup_failed_to_open") return this.redirectToGoogle(prompt);
      if ((e as { gisType?: string }).gisType === "popup_closed") throw new Error("Google sign-in was cancelled.");
      throw e;
    }
    if (!code.code) throw new Error(`Google sign-in failed: ${code.error_description ?? code.error ?? "no authorization code"}.`);
    await this.exchange(code.code, this.cfg.popupRedirectUri);
  }

  private async redirectToGoogle(prompt: string): Promise<void> {
    const g = await this.gis();
    const state = b64(randomBytes(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    this.storage.setItem(STATE_KEY, state);
    this.storage.setItem(RETURN_KEY, location.pathname === REDIRECT_PATH ? "/" : location.pathname + location.search);
    g.accounts.oauth2
      .initCodeClient({
        client_id: this.cfg.clientId,
        scope: this.cfg.scopes.join(" "),
        include_granted_scopes: false,
        ux_mode: "redirect",
        redirect_uri: this.origin + REDIRECT_PATH,
        state,
        select_account: prompt === "select_account",
        ...(this.hint ? { login_hint: this.hint } : {}),
      })
      .requestCode();
    // the page is leaving for Google
    await new Promise<never>(() => {});
  }

  /**
   * Back from Google in redirect UX (`/auth/google?code=…&state=…`): checks the state, exchanges the code. Returns
   * the path to continue at. Throws an error to show to the user (cancelled, state mismatch, exchange refused).
   */
  async completeRedirect(params: URLSearchParams): Promise<string> {
    const expected = this.storage.getItem(STATE_KEY);
    const back = this.storage.getItem(RETURN_KEY) || "/";
    this.storage.removeItem(STATE_KEY);
    this.storage.removeItem(RETURN_KEY);
    const error = params.get("error");
    if (error) throw new Error(error === "access_denied" ? "Google sign-in was cancelled." : `Google sign-in failed (${error}).`);
    const code = params.get("code");
    const state = params.get("state");
    if (!expected || !state || state !== expected)
      throw new Error("Google sign-in could not be completed (the answer does not match this browser's request). Try again.");
    if (!code) throw new Error("Google sign-in failed: no authorization code.");
    await this.exchange(code, this.origin + REDIRECT_PATH);
    return back.startsWith("/") && !back.startsWith("//") ? back : "/";
  }

  private async exchange(code: string, redirectUri: string): Promise<void> {
    const r = await this.api<{ access_token?: string; expires_in?: number; refresh_token?: string; scope?: string }>("token", {
      code,
      redirect_uri: redirectUri,
    });
    if (r.status !== 200 || !r.body.access_token) {
      if (notConfigured(r)) {
        // the code cannot be used any more; the next sign-in (a new user gesture) uses the token model
        this.fallBackToTokenModel();
        this.onChange(this.signedIn);
        throw new Error("Google's token service is unavailable right now. Sign in with Google again: Google may then ask every hour.");
      }
      if (r.status >= 500) throw new GoogleTokenServiceUnavailable();
      throw new Error(`Google sign-in failed (${r.body.error ?? r.status}).`);
    }
    this.mode = "code";
    this.setAccess(r.body.access_token, r.body.expires_in, r.body.scope);
    // Identity Services' code model always asks for offline access, so a refresh token is expected; keep the old one otherwise
    if (r.body.refresh_token) this.refreshToken = r.body.refresh_token;
    this.changed();
  }

  private signInWithTokenModel(prompt: "" | "consent" | "select_account"): Promise<void> {
    return this.gis().then(
      (g) =>
        new Promise<void>((resolve, reject) => {
          this.tokenClient ??= g.accounts.oauth2.initTokenClient({
            client_id: this.cfg.clientId,
            scope: this.cfg.scopes.join(" "),
            callback: () => {},
          });
          const client = this.tokenClient;
          client.callback = (r) => {
            if (!r.access_token) return reject(new Error(r.error_description ?? r.error ?? "Google sign-in failed."));
            this.setAccess(r.access_token, r.expires_in, r.scope);
            this.changed();
            resolve();
          };
          client.error_callback = (e) =>
            reject(
              e.type === "popup_failed_to_open" ? new GoogleSignInRequired() : new Error(e.message ?? "Google sign-in was cancelled."),
            );
          client.requestAccessToken({ prompt, ...(this.hint ? { hint: this.hint } : {}) });
        }),
    );
  }

  setHint(email: string) {
    this.hint = email || undefined;
  }

  /** Reuses what an earlier page load kept: the access token until it expires, and the refresh token. */
  restore(t: SavedToken): boolean {
    if (t.hint) this.hint = t.hint;
    if (t.scope) this.granted = t.scope;
    if (t.refreshToken) {
      this.refreshToken = t.refreshToken;
      this.mode = "code";
    }
    if (t.token && Date.now() < t.expiresAt) {
      this.token = t.token;
      this.expiresAt = t.expiresAt;
    }
    this.onChange(this.signedIn);
    return this.signedIn;
  }

  /** A new access token from the refresh token, through the Worker; one request at a time, never a popup. */
  private refresh(): Promise<string> {
    this.refreshing ??= (async () => {
      try {
        const r = await this.api<{ access_token?: string; expires_in?: number; scope?: string }>("refresh", {
          refresh_token: this.refreshToken,
        });
        if (r.status === 200 && r.body.access_token) {
          this.setAccess(r.body.access_token, r.body.expires_in, r.body.scope);
          this.changed();
          return r.body.access_token;
        }
        if (r.status === 400 && DEAD_GRANT.has(r.body.error ?? "")) {
          // revoked, expired (7 days in OAuth Testing mode) or the client changed: only a new sign-in helps
          this.refreshToken = undefined;
          this.token = null;
          this.changed();
          throw new GoogleSignInRequired();
        }
        if (notConfigured(r)) {
          // the Worker lost its client secret: one-hour tokens from the token model at the next user gesture; the
          // refresh token stays sealed and is tried again at the next page load
          this.fallBackToTokenModel();
          this.token = null;
          this.changed();
          throw new GoogleSignInRequired();
        }
        // a Worker or Google hiccup: keep the refresh token and retry at the next sync
        throw new GoogleTokenServiceUnavailable();
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Token provider for the Drive adapter. */
  getAccessToken = async (opts?: { refresh: boolean }): Promise<string> => {
    if (this.token && !opts?.refresh && Date.now() < this.expiresAt) return this.token;
    // offline, nothing is attempted: no request to the Worker, no popup, and the refresh token stays
    if (!this.online) throw new DriveOfflineError();
    if (this.refreshToken && !this.workerDown) return this.refresh();
    this.token = null;
    this.changed();
    if (this.mode !== "token") throw new GoogleSignInRequired();
    // token model: Google gives no refresh token in the browser, so ask for a new token (a popup, if allowed)
    try {
      await this.signInWithTokenModel("");
    } catch (e) {
      throw e instanceof GoogleSignInRequired ? e : new GoogleSignInRequired();
    }
    return this.token as unknown as string;
  };

  signOut() {
    const access = this.token;
    const refresh = this.refreshToken;
    this.token = null;
    this.expiresAt = 0;
    this.refreshToken = undefined;
    this.changed();
    // revoking the refresh token also ends its access tokens; best effort, nothing to show if it fails
    if (refresh) void this.api("revoke", { token: refresh }).catch(() => undefined);
    else if (access) window.google?.accounts.oauth2.revoke(access, () => {});
  }
}

/** Google Picker restricted to folders; resolves to the picked folder id, or null if cancelled. */
/**
 * Prefilled search, so list folders ("Strandbox · <list code>", older "Strandbox – <name>" and "Strandbox list") come
 * first; the user can clear it.
 * https://developers.google.com/workspace/drive/picker/reference/picker.view.setquery
 */
const PICKER_QUERY = "Strandbox";

export async function pickFolder(cfg: AppConfig, token: string): Promise<string | null> {
  return (await pickFolders(cfg, token))[0] ?? null;
}

/**
 * Google Picker restricted to folders; resolves to the picked folder ids (empty if cancelled). With the drive.file
 * scope, picking an item grants the app access to it; `setAppId` (the Cloud project number) "is required for the
 * drive.file scope" (https://developers.google.com/workspace/drive/picker/reference/picker.pickerbuilder.setappid).
 * `multiple` turns on MULTISELECT_ENABLED (https://developers.google.com/workspace/drive/picker/reference/picker.feature).
 */
export async function pickFolders(
  cfg: AppConfig,
  token: string,
  opts: { multiple?: boolean; title?: string; fileIds?: string[] } = {},
): Promise<string[]> {
  await loadScript("https://apis.google.com/js/api.js");
  await new Promise<void>((resolve, reject) =>
    window.gapi?.load("picker", { callback: resolve, onerror: () => reject(new Error("Picker failed to load")) }),
  );
  const p = window.google?.picker;
  if (!p) throw new Error("Google Picker did not load.");
  return new Promise((resolve) => {
    const mine = new p.DocsView(p.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true)
      .setMimeTypes("application/vnd.google-apps.folder")
      .setQuery(PICKER_QUERY);
    const shared = new p.DocsView(p.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true)
      .setOwnedByMe(false)
      .setMimeTypes("application/vnd.google-apps.folder")
      .setQuery(PICKER_QUERY);
    // narrowed to known folder ids (a pasted link, a list to grant access to): "Sets the file IDs included in the view
    // … If you include the file ID of a file that the user doesn't have access to, the file is excluded from the view"
    // (https://developers.google.com/workspace/drive/picker/reference/picker.docsview.setfileids); it overrides
    // setParent/setEnableDrives, so neither is set. The user confirms with one click (proposal 0008).
    const only = opts.fileIds?.length
      ? new p.DocsView(p.ViewId.FOLDERS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(true)
          .setMimeTypes("application/vnd.google-apps.folder")
          .setFileIds(opts.fileIds.join(","))
      : null;
    let b = new p.PickerBuilder().setTitle(opts.title ?? "Choose a Strandbox list folder");
    b = only ? b.addView(only) : b.addView(shared).addView(mine);
    b = b.setOAuthToken(token).setCallback((data: Record<string, unknown>) => {
      const action = data[p.Response.ACTION];
      if (action === p.Action.PICKED) {
        const docs = data[p.Response.DOCUMENTS] as Record<string, string>[];
        resolve(docs.map((d) => d[p.Document.ID]).filter((x): x is string => typeof x === "string"));
      } else if (action === p.Action.CANCEL) resolve([]);
    });
    if (opts.multiple) b = b.enableFeature(p.Feature.MULTISELECT_ENABLED);
    if (cfg.appId) b = b.setAppId(cfg.appId);
    if (cfg.apiKey) b = b.setDeveloperKey(cfg.apiKey);
    b.build().setVisible(true);
  });
}
