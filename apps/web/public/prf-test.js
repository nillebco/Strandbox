// Passkey PRF consistency check for strandbox.app (same relying party as the app, so the same passkeys show up).
// Uses its own salt: the fingerprints it shows cannot be used to derive the app's identity key.
const RP_ID = location.hostname === "localhost" ? "localhost" : "strandbox.app";
const enc = new TextEncoder();
const b64url = (b) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = (b) => crypto.subtle.digest("SHA-256", b);
const results = [];

function device() {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "?";
  const br = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "?";
  return `${os} · ${br}`;
}

function render() {
  const body = document.getElementById("results");
  body.replaceChildren(
    ...results.map((r) => {
      const tr = document.createElement("tr");
      for (const [v, mono] of [
        [r.time, false],
        [r.credential, true],
        [r.fingerprint, true],
        [r.device, false],
      ]) {
        const td = document.createElement("td");
        td.textContent = v;
        if (mono) td.className = "mono";
        tr.append(td);
      }
      return tr;
    }),
  );
  document.getElementById("copy").hidden = results.length === 0;
}

async function run() {
  const err = document.getElementById("error");
  err.textContent = "";
  if (!window.PublicKeyCredential) {
    err.textContent = "This browser does not support passkeys.";
    return;
  }
  try {
    const salt = new Uint8Array(await sha256(enc.encode("strandbox/prf-test/v1")));
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: RP_ID,
        userVerification: "preferred",
        extensions: { prf: { eval: { first: salt } } },
      },
    });
    const ext = cred.getClientExtensionResults();
    const first = ext.prf?.results?.first;
    const credential = `${b64url(cred.rawId).slice(0, 16)}…`;
    let fingerprint;
    if (first) {
      const h = hex(await sha256(first)).slice(0, 16);
      fingerprint = h.match(/.{4}/g).join(" ");
    } else fingerprint = ext.prf ? "no PRF result (PRF not supported for this passkey)" : "no PRF support";
    results.push({ time: new Date().toLocaleTimeString(), credential, fingerprint, device: device() });
    render();
  } catch (e) {
    err.textContent =
      e && e.name === "NotAllowedError"
        ? "Cancelled, or no passkey for strandbox.app on this device."
        : String(e && e.message ? e.message : e);
  }
}

document.getElementById("run").addEventListener("click", run);
document.getElementById("copy").addEventListener("click", () => {
  const text = results.map((r) => `${r.time}\t${r.credential}\t${r.fingerprint}\t${r.device}`).join("\n");
  navigator.clipboard?.writeText(text);
});
