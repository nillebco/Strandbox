// Sign-in page for a Strandbox agent's Google account (docs/proposals/0007-python-agent.md).
// Identity Services code model, popup UX (https://developers.google.com/identity/oauth2/web/guides/use-code-model);
// the code is exchanged by the Worker (/api/google/token, proposal 0005), which holds the client secret.
// The refresh token is only shown on this page: nothing is stored (no localStorage, IndexedDB or cookie) or logged.
const SCOPE = "https://www.googleapis.com/auth/drive";
const GIS = "https://accounts.google.com/gsi/client";
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// popup codes are exchanged with "postmessage" like the web app (proposal 0005, to verify against real Google);
// ?redirect_uri=origin uses the page origin instead
const redirectUri = params.get("redirect_uri") === "origin" ? location.origin : "postmessage";
let clientId = "";

function fail(message) {
  $("error").textContent = message;
  $("status").textContent = "";
}

async function api(route, body) {
  let res;
  try {
    res = await fetch(`/api/google/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XmlHttpRequest" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new Error("The Strandbox server cannot be reached.");
  }
  let json = {};
  try {
    json = await res.json();
  } catch {
    // non-JSON answer
  }
  return { status: res.status, body: json };
}

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = GIS;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Google Identity Services did not load."));
    document.head.appendChild(s);
  });
}

async function accountOf(accessToken) {
  try {
    const res = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId)", {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    });
    if (!res.ok) return "";
    const j = await res.json();
    return j.user?.emailAddress ?? "";
  } catch {
    return "";
  }
}

function requestCode() {
  return new Promise((resolve, reject) => {
    window.google.accounts.oauth2
      .initCodeClient({
        client_id: clientId,
        scope: SCOPE,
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

async function signIn() {
  $("error").textContent = "";
  $("signin").disabled = true;
  try {
    await loadGis();
    const code = await requestCode();
    if (!code?.code) throw new Error(`Google sign-in failed (${code?.error ?? "no authorization code"}).`);
    $("status").textContent = "Exchanging the code…";
    const r = await api("token", { code: code.code, redirect_uri: redirectUri });
    if (r.status !== 200 || !r.body.access_token) throw new Error(`Google sign-in failed (${r.body.error ?? r.status}).`);
    if (!r.body.refresh_token)
      throw new Error(
        "Google returned no refresh token. Remove Strandbox from the agent account's third-party access (myaccount.google.com/permissions) and sign in again.",
      );
    const email = await accountOf(r.body.access_token);
    $("account").textContent = email || "(unknown)";
    $("token").value = r.body.refresh_token;
    $("result").hidden = false;
    $("status").textContent = "";
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  } finally {
    $("signin").disabled = !clientId;
  }
}

function clear() {
  $("token").value = "";
  $("account").textContent = "";
  $("result").hidden = true;
}

async function init() {
  $("status").textContent = "Checking the Strandbox server…";
  try {
    const r = await api("status", {});
    if (r.status !== 200 || r.body.available !== true || typeof r.body.client_id !== "string") {
      fail("Google sign-in through the Strandbox server is not available here.");
      return;
    }
    clientId = r.body.client_id;
    $("status").textContent = "";
    $("signin").disabled = false;
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
}

$("signin").addEventListener("click", () => void signIn());
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("token").value);
    $("status").textContent = "Copied. Paste it where it belongs, then clear it from the page.";
  } catch {
    $("token").select();
    $("status").textContent = "Select the text and copy it by hand.";
  }
});
$("clear").addEventListener("click", clear);
window.addEventListener("pagehide", clear);
void init();
