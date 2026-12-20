/**
 * Offline check in headless Chrome (not a CI test):
 *  - age-encryption X25519 in the browser;
 *  - PRF extension of the virtual WebAuthn authenticator (CDP WebAuthn.addVirtualAuthenticator, hasPrf).
 * Usage: node scripts/browser-check/run.mjs   (Chrome required: CHROME=/path/to/chrome)
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json" };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname === "/" ? "/scripts/browser-check/page.html" : url.pathname;
  const file = normalize(join(ROOT, p));
  if (!file.startsWith(ROOT)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const port = server.address().port;

const chrome = spawn(
  process.env.CHROME ?? "google-chrome",
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--remote-debugging-port=0",
    "--user-data-dir=/tmp/strandbox-chrome-check",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  chrome.stderr.on("data", (d) => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) resolve(m[1]);
  });
  setTimeout(() => reject(new Error("Chrome did not start")), 15000);
});
const http = wsUrl.replace("ws://", "http://").replace(/\/devtools\/browser\/.*/, "");
const targets = await (await fetch(`${http}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
    ws.send(JSON.stringify({ id: i, method, params }));
  });

const result = { chrome: (await send("Browser.getVersion")).product };
await send("WebAuthn.enable");
async function runWith(hasPrf) {
  const { authenticatorId } = await send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf },
  });
  await send("Page.navigate", { url: `http://localhost:${port}/?prf=${hasPrf}` });
  let out = null;
  for (let i = 0; i < 50 && !out; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const r = await send("Runtime.evaluate", { expression: "JSON.stringify(window.__result ?? null)", returnByValue: true });
    out = JSON.parse(r.result.value);
  }
  await send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
  return out;
}
result.withPrf = await runWith(true);
result.withoutPrf = await runWith(false);
console.log(JSON.stringify(result, null, 1));
ws.close();
chrome.kill();
server.close();
