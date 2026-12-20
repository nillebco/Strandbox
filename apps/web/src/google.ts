/**
 * Google Identity Services (token model) and Google Picker, loaded from Google's script URLs.
 * https://developers.google.com/identity/oauth2/web/guides/use-token-model
 * https://developers.google.com/workspace/drive/picker/guides/overview
 * The access token stays in memory only and is never logged.
 */
import type { AppConfig } from "./config.js";

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
}
interface TokenClient {
  callback: (r: TokenResponse) => void;
  error_callback?: (e: { type?: string; message?: string }) => void;
  requestAccessToken(o?: { prompt?: string; hint?: string }): void;
}
interface GoogleNs {
  accounts: {
    oauth2: {
      initTokenClient(c: {
        client_id: string;
        scope: string;
        callback: (r: TokenResponse) => void;
        error_callback?: (e: { type?: string; message?: string }) => void;
      }): TokenClient;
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
function loadScript(src: string): Promise<void> {
  let p = loaded.get(src);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`could not load ${new URL(src).host}`));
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

/** A Google access token kept for the rest of its lifetime, plus the account to preselect next time. */
export interface SavedToken {
  token: string;
  expiresAt: number;
  hint?: string;
}

export class GoogleAuth {
  private client: TokenClient | null = null;
  private token: string | null = null;
  private expiresAt = 0;
  private hint: string | undefined;
  /** Called when a token was obtained or lost (for the UI). */
  onChange: (signedIn: boolean) => void = () => {};
  /** Called with each new token (to keep it, sealed, for the rest of its hour), or null when it is dropped. */
  onToken: (t: SavedToken | null) => void = () => {};

  constructor(private readonly cfg: AppConfig) {}

  get signedIn(): boolean {
    return this.token !== null && Date.now() < this.expiresAt;
  }

  private async init(): Promise<TokenClient> {
    if (this.client) return this.client;
    if (!this.cfg.clientId) throw new Error("VITE_GOOGLE_CLIENT_ID is not configured.");
    await loadScript("https://accounts.google.com/gsi/client");
    const g = window.google;
    if (!g) throw new Error("Google Identity Services did not load.");
    this.client = g.accounts.oauth2.initTokenClient({ client_id: this.cfg.clientId, scope: this.cfg.scopes.join(" "), callback: () => {} });
    return this.client;
  }

  /** Opens Google's consent / account popup. Must be called from a user gesture the first time. */
  async signIn(prompt: "" | "consent" | "select_account" = ""): Promise<void> {
    const client = await this.init();
    await new Promise<void>((resolve, reject) => {
      client.callback = (r) => {
        if (!r.access_token) return reject(new Error(r.error_description ?? r.error ?? "Google sign-in failed."));
        this.token = r.access_token;
        // renew a minute early
        this.expiresAt = Date.now() + (Number(r.expires_in ?? 3600) - 60) * 1000;
        this.onToken({ token: r.access_token, expiresAt: this.expiresAt, ...(this.hint ? { hint: this.hint } : {}) });
        resolve();
      };
      client.error_callback = (e) =>
        reject(e.type === "popup_failed_to_open" ? new GoogleSignInRequired() : new Error(e.message ?? "Google sign-in was cancelled."));
      client.requestAccessToken({ prompt, ...(this.hint ? { hint: this.hint } : {}) });
    });
    this.onChange(true);
  }

  setHint(email: string) {
    this.hint = email || undefined;
  }

  /** Reuses a token kept from an earlier page load (until it expires), so unlocking needs no new Google sign-in. */
  restore(t: SavedToken): boolean {
    if (t.hint) this.hint = t.hint;
    if (Date.now() >= t.expiresAt) return false;
    this.token = t.token;
    this.expiresAt = t.expiresAt;
    this.onChange(true);
    return true;
  }

  /** Token provider for the Drive adapter: re-requests a token when expired (GIS has no refresh token in the browser). */
  getAccessToken = async (opts?: { refresh: boolean }): Promise<string> => {
    if (this.token && !opts?.refresh && Date.now() < this.expiresAt) return this.token;
    this.token = null;
    this.onChange(false);
    this.onToken(null);
    try {
      await this.signIn("");
    } catch (e) {
      throw e instanceof GoogleSignInRequired ? e : new GoogleSignInRequired();
    }
    return this.token as unknown as string;
  };

  signOut() {
    const t = this.token;
    this.token = null;
    this.expiresAt = 0;
    this.onToken(null);
    if (t) window.google?.accounts.oauth2.revoke(t, () => {});
    this.onChange(false);
  }
}

/** Google Picker restricted to folders; resolves to the picked folder id, or null if cancelled. */
/**
 * Prefilled search, so list folders ("Strandbox – <name>", older "Strandbox list") come first; the user can clear it.
 * https://developers.google.com/workspace/drive/picker/reference/picker.view.setquery
 */
const PICKER_QUERY = "Strandbox";

export async function pickFolder(cfg: AppConfig, token: string): Promise<string | null> {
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
    let b = new p.PickerBuilder()
      .setTitle("Choose a Strandbox list folder")
      .addView(shared)
      .addView(mine)
      .setOAuthToken(token)
      .setCallback((data: Record<string, unknown>) => {
        const action = data[p.Response.ACTION];
        if (action === p.Action.PICKED) {
          const docs = data[p.Response.DOCUMENTS] as Record<string, string>[];
          resolve(docs[0]?.[p.Document.ID] ?? null);
        } else if (action === p.Action.CANCEL) resolve(null);
      });
    if (cfg.appId) b = b.setAppId(cfg.appId);
    if (cfg.apiKey) b = b.setDeveloperKey(cfg.apiKey);
    b.build().setVisible(true);
  });
}
