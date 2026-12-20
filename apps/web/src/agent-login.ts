/**
 * Sign-in page for a Strandbox agent (docs/proposals/0007-python-agent.md), a standalone page of the web build.
 *
 * - `?mode=dedicated` (default): the agent's own Google account, scope `drive` (it sees what is shared with it).
 * - `?mode=own`: the user's account, scope `drive.file` only, then the Google Picker to choose the list folders the
 *   agent may use (picking grants this app access to the picked items; setAppId is required for drive.file:
 *   https://developers.google.com/workspace/drive/picker/reference/picker.pickerbuilder.setappid).
 *
 * Identity Services code model, popup UX (https://developers.google.com/identity/oauth2/web/guides/use-code-model);
 * the Worker exchanges the code (/api/google/token, proposal 0005). The refresh token is only shown here: nothing is
 * stored (no localStorage, IndexedDB or cookie) and nothing is logged.
 */
import { readConfig } from "./config.js";
import { loadScript, pickFolders } from "./google.js";

const DRIVE = "https://www.googleapis.com/auth/drive";
const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
const cfg = readConfig(import.meta.env as Record<string, string | undefined>);
const params = new URLSearchParams(location.search);
const own = params.get("mode") === "own";
// popup codes are exchanged with the same redirect_uri as the web app (proposal 0005); ?redirect_uri=origin overrides
const redirectUri = params.get("redirect_uri") === "origin" ? location.origin : cfg.popupRedirectUri;
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let access = "";
const picked: string[] = [];

function fail(message: string) {
  el("error").textContent = message;
  el("status").textContent = "";
}

async function exchange(code: string): Promise<{ access_token?: string; refresh_token?: string; error?: string; status: number }> {
  let res: Response;
  try {
    res = await fetch("/api/google/token", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XmlHttpRequest" },
      body: JSON.stringify({ code, redirect_uri: redirectUri }),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new Error("The Strandbox server cannot be reached.");
  }
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; error?: string };
  return { ...body, status: res.status };
}

async function accountOf(token: string): Promise<string> {
  try {
    const res = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!res.ok) return "";
    return ((await res.json()) as { user?: { emailAddress?: string } }).user?.emailAddress ?? "";
  } catch {
    return "";
  }
}

function requestCode(): Promise<{ code?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const g = window.google;
    if (!g) return reject(new Error("Google Identity Services did not load."));
    g.accounts.oauth2
      .initCodeClient({
        client_id: cfg.clientId,
        scope: own ? DRIVE_FILE : DRIVE,
        // never add back scopes granted earlier (e.g. full Drive given to the web app): own mode must stay limited
        include_granted_scopes: false,
        ux_mode: "popup",
        select_account: true,
        callback: resolve,
        error_callback: (e) =>
          reject(
            new Error(
              e?.type === "popup_failed_to_open"
                ? "The Google window could not open: allow pop-ups for this site."
                : "Google sign-in was cancelled.",
            ),
          ),
      })
      .requestCode();
  });
}

function renderFolders() {
  const ul = el("folder-list");
  ul.replaceChildren(
    ...picked.map((id) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
      a.textContent = id;
      a.target = "_blank";
      a.rel = "noreferrer";
      li.append(a);
      return li;
    }),
  );
  el("folders").hidden = false;
}

async function pick() {
  try {
    const ids = await pickFolders(cfg, access, { multiple: true, title: "Choose the list folders the agent may use" });
    for (const id of ids) if (!picked.includes(id)) picked.push(id);
    renderFolders();
    if (!picked.length) fail("No folder chosen: the agent will have access to no list. Choose at least one list folder.");
    else el("error").textContent = "";
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
}

async function signIn() {
  el("error").textContent = "";
  el<HTMLButtonElement>("signin").disabled = true;
  try {
    if (!cfg.clientId) throw new Error("Google sign-in is not configured on this site.");
    await loadScript("https://accounts.google.com/gsi/client");
    const code = await requestCode();
    if (!code.code) throw new Error(`Google sign-in failed (${code.error ?? "no authorization code"}).`);
    el("status").textContent = "Exchanging the code…";
    const r = await exchange(code.code);
    if (r.status !== 200 || !r.access_token) throw new Error(`Google sign-in failed (${r.error ?? r.status}).`);
    if (!r.refresh_token)
      throw new Error("Google returned no refresh token. Remove Strandbox from myaccount.google.com/permissions and sign in again.");
    access = r.access_token;
    el("account").textContent = (await accountOf(access)) || "(unknown)";
    el<HTMLTextAreaElement>("token").value = r.refresh_token;
    el("result").hidden = false;
    el("status").textContent = "";
    if (own) await pick();
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  } finally {
    el<HTMLButtonElement>("signin").disabled = false;
  }
}

function clear() {
  el<HTMLTextAreaElement>("token").value = "";
  el("account").textContent = "";
  el("result").hidden = true;
  access = "";
}

el("intro-dedicated").hidden = own;
el("intro-own").hidden = !own;
el("signin").textContent = own ? "Sign in with your Google account" : "Sign in with the agent's Google account";
el("signin").addEventListener("click", () => void signIn());
el("pick").addEventListener("click", () => void pick());
el("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(el<HTMLTextAreaElement>("token").value);
    el("status").textContent = "Copied. Paste it at the prompt, then clear it from the page.";
  } catch {
    el<HTMLTextAreaElement>("token").select();
    el("status").textContent = "Select the text and copy it by hand.";
  }
});
el("clear").addEventListener("click", clear);
window.addEventListener("pagehide", clear);
