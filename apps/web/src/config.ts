/** Runtime configuration: Vite env and the WebAuthn relying-party id. Values here are public (they ship in the bundle). */

export const PRODUCTION_RP_ID = "strandbox.app";

/** The restricted full-Drive scope: never requested by default, but tokens granted it earlier keep working. */
export const DRIVE_FULL_SCOPE = "https://www.googleapis.com/auth/drive";

/**
 * Non-sensitive scopes only (docs/proposals/0008-drive-file-scope.md): the files the app creates or the user picks in
 * the Google Picker, plus the hidden app-data folder for the identity backup.
 * https://developers.google.com/workspace/drive/api/guides/api-specific-auth
 */
export const DEFAULT_SCOPES = ["https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/drive.appdata"];

/**
 * How the app gets Google tokens (proposal 0005): `code` = Identity Services code model + the Worker's /api/google
 * (refresh token, no popup after the first sign-in); `token` = the token model alone (a popup every hour, no Worker);
 * `auto` = `code` when POST /api/google/status says the Worker is configured, otherwise `token`.
 */
export type AuthMode = "code" | "token" | "auto";

export interface AppConfig {
  clientId: string;
  apiKey: string;
  appId: string;
  scopes: string[];
  authMode: AuthMode;
  /** `redirect_uri` sent with a code obtained in a popup (proposal 0005: "postmessage", to verify against real Google). */
  popupRedirectUri: string;
}

export function readConfig(env: Record<string, string | undefined>): AppConfig {
  const scopes = (env.VITE_GOOGLE_SCOPES ?? "").split(/\s+/).filter(Boolean);
  return {
    clientId: env.VITE_GOOGLE_CLIENT_ID ?? "",
    apiKey: env.VITE_GOOGLE_API_KEY ?? "",
    appId: env.VITE_GOOGLE_APP_ID ?? "",
    scopes: scopes.length ? scopes : DEFAULT_SCOPES,
    authMode: env.VITE_GOOGLE_AUTH_MODE === "code" || env.VITE_GOOGLE_AUTH_MODE === "token" ? env.VITE_GOOGLE_AUTH_MODE : "auto",
    popupRedirectUri: env.VITE_GOOGLE_CODE_REDIRECT_URI || "postmessage",
  };
}

/**
 * WebAuthn rpId. Changing it breaks every passkey derivation (the PRF output depends on it), so it is never derived
 * from an arbitrary host: `strandbox.app` (and its sub-domains) in production, `localhost` in development; anything
 * else (a preview deployment, an IP address) is refused.
 */
export function rpIdFor(hostname: string): string {
  if (hostname === PRODUCTION_RP_ID || hostname.endsWith(`.${PRODUCTION_RP_ID}`)) return PRODUCTION_RP_ID;
  if (hostname === "localhost") return "localhost";
  throw new Error(`Passkeys only work on ${PRODUCTION_RP_ID} or localhost (this page is served from ${hostname}).`);
}

/** Accepts a Drive folder link (…/folders/<id>…, ?id=<id>) or a bare id. */
export function parseFolderId(input: string): string | null {
  const s = input.trim();
  const m = s.match(/\/folders\/([A-Za-z0-9_-]{10,})/) ?? s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (m) return m[1] as string;
  return /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : null;
}
