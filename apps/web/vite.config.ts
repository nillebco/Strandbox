import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Emits /sw.js, a small hand-written service worker that precaches the built app shell (docs/proposals/0004).
 * The cache name changes with the shell's content, so a deploy replaces the cache. Cross-origin requests (Google
 * APIs, Identity Services, Picker) and the Worker's /api/* are never handled or cached.
 */
/** Standalone pages built as extra entries (not the app shell): never cached, never answered with the shell. */
const STANDALONE_ENTRIES = ["agent-login.html", "drive-file-test.html"];

function serviceWorker(): Plugin {
  return {
    name: "strandbox-service-worker",
    apply: "build",
    generateBundle(_opts, bundle) {
      const publicFiles = readdirSync(join(__dirname, "public")).filter((f) => !f.startsWith("_"));
      // standalone pages of public/ (e.g. prf-test.html) are not cached: Cloudflare redirects /x.html to /x, and a
      // redirected response cannot answer a navigation; the worker lets them go to the network
      const pages = publicFiles.filter((f) => f.endsWith(".html")).flatMap((f) => [`/${f}`, `/${f.slice(0, -5)}`]);
      // standalone pages built by Vite (agent-login.html) are handled like those of public/
      for (const f of STANDALONE_ENTRIES) pages.push(`/${f}`, `/${f.slice(0, -5)}`);
      const shell = ["/", ...Object.keys(bundle).map((f) => `/${f}`), ...publicFiles.map((f) => `/${f}`)].filter(
        (f) => f !== "/index.html" && f !== "/sw.js" && !pages.includes(f),
      );
      shell.sort();
      const hash = createHash("sha256");
      for (const f of Object.keys(bundle).sort()) {
        const o = bundle[f];
        hash.update(f).update(o?.type === "chunk" ? o.code : o?.type === "asset" ? o.source : "");
      }
      const version = hash.digest("hex").slice(0, 16);
      this.emitFile({ type: "asset", fileName: "sw.js", source: swSource(version, shell, pages) });
    },
  };
}

const swSource = (
  version: string,
  shell: string[],
  pages: string[],
) => `// Generated at build time by vite.config.ts (strandbox-service-worker). Do not edit.
const CACHE = "strandbox-shell-${version}";
const SHELL = ${JSON.stringify(shell)};
const PAGES = ${JSON.stringify(pages)};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("strandbox-shell-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // only the app's own origin: Google API traffic never goes through this cache
  if (url.origin !== self.location.origin) return;
  // the Worker's API (proposal 0005) is never answered from or stored in the cache
  if (url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    // standalone pages of public/ go to the network; every other navigation (including the Google sign-in return
    // /auth/google?code=…, whose query string stays in the page's address) gets the cached app shell
    if (PAGES.includes(url.pathname)) return;
    event.respondWith(caches.match("/", { cacheName: CACHE }).then((r) => r || fetch(req)));
    return;
  }
  if (!SHELL.includes(url.pathname)) return;
  event.respondWith(caches.match(url.pathname, { cacheName: CACHE }).then((r) => r || fetch(req)));
});
`;

export default defineConfig({
  plugins: [react(), serviceWorker()],
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    // the agent sign-in page (docs/proposals/0007) is a second, standalone entry
    rollupOptions: {
      input: Object.fromEntries([
        ["main", join(__dirname, "index.html")],
        ...STANDALONE_ENTRIES.map((f) => [f.slice(0, -5), join(__dirname, f)]),
      ]),
    },
  },
  // STRANDBOX_API_PROXY=http://localhost:8787 forwards /api/* to a local `npx wrangler dev` (proposal 0005)
  server: {
    port: 5173,
    strictPort: true,
    ...(process.env.STRANDBOX_API_PROXY ? { proxy: { "/api": process.env.STRANDBOX_API_PROXY } } : {}),
  },
  preview: { port: 4173, strictPort: true },
});
