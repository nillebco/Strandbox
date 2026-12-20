// Renders the PNG and ICO app icons from the SVG marks in public/ with Playwright's Chromium.
// Run from apps/web: `node scripts/icons.mjs [outDir]` (default public/). The outputs are committed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const pub = join(import.meta.dirname, "..", "public");
const out = process.argv[2] ?? pub;
mkdirSync(out, { recursive: true });
const svg = (f) => readFileSync(join(pub, f), "utf8");
// iOS rounds the corners itself: the touch icon is the full-bleed maskable art with a larger motif
const apple = svg("icon-maskable.svg").replace("scale(0.66)", "scale(0.8)");

const browser = await chromium.launch();
async function render(source, size) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  const src = `data:image/svg+xml;base64,${Buffer.from(source).toString("base64")}`;
  await page.setContent(`<html><body style="margin:0"><img width="${size}" height="${size}" src="${src}"></body></html>`);
  await page.locator("img").evaluate((i) => i.decode());
  const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  await page.close();
  return png;
}

const targets = [
  ["icon-192.png", svg("icon.svg"), 192],
  ["icon-512.png", svg("icon.svg"), 512],
  ["icon-maskable-512.png", svg("icon-maskable.svg"), 512],
  ["apple-touch-icon.png", apple, 180],
];
for (const [name, source, size] of targets) writeFileSync(join(out, name), await render(source, size));

// favicon.ico: PNG entries; the simplified mark (fewer, thicker strands) at 16 and 32, the full one at 48
const entries = [
  [16, await render(svg("favicon.svg"), 16)],
  [32, await render(svg("favicon.svg"), 32)],
  [48, await render(svg("icon.svg"), 48)],
];
const header = Buffer.alloc(6 + 16 * entries.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(entries.length, 4);
let offset = header.length;
entries.forEach(([size, png], i) => {
  const o = 6 + 16 * i;
  header.writeUInt8(size, o);
  header.writeUInt8(size, o + 1);
  header.writeUInt16LE(1, o + 4);
  header.writeUInt16LE(32, o + 6);
  header.writeUInt32LE(png.length, o + 8);
  header.writeUInt32LE(offset, o + 12);
  offset += png.length;
});
writeFileSync(join(out, "favicon.ico"), Buffer.concat([header, ...entries.map(([, png]) => png)]));
await browser.close();
