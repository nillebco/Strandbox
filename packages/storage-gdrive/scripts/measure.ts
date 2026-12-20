/**
 * Counts Drive calls and wall-clock time of the web app's flows on the fake Drive, with an artificial latency per call.
 * Run: pnpm --filter @strandbox/storage-gdrive exec tsx scripts/measure.ts [latency-ms]
 */
import { ListEngine, MemoryStore } from "@strandbox/core";
import { generateDevice, generateIdentity } from "@strandbox/crypto";
import { createTask, TASKS_APP } from "@strandbox/tasks";
import { FakeDrive } from "../src/fake.js";
import { GDriveAdapter } from "../src/index.js";

const latency = Number(process.argv[2] ?? 100);
const d = new FakeDrive();
const alice = d.addAccount("alice@example.com");
const slow: typeof fetch = async (input, init) => {
  await new Promise((r) => setTimeout(r, latency));
  return d.fetch(input as string, init);
};
const adapter = () => new GDriveAdapter({ getAccessToken: async () => alice.token, fetch: slow, sleep: async () => {} });
const me = { identity: await generateIdentity(), device: generateDevice() };
const store = new MemoryStore();

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const c0 = d.calls.length;
  const t0 = performance.now();
  const r = await fn();
  console.log(
    `${name.padEnd(34)} ${String(d.calls.length - c0).padStart(3)} calls ${String(Math.round(performance.now() - t0)).padStart(6)} ms`,
  );
  return r;
}

console.log(`latency ${latency} ms per Drive call`);
console.log("-- synchronous writes (engine default, as before proposal 0004)");
const A = adapter();
const L = await step("create (create + sync)", async () => {
  const e = await ListEngine.create(A, me, TASKS_APP, "Groceries", { store });
  await e.sync();
  return e;
});
for (let i = 0; i < 3; i++) await step(`add a task #${i + 1}`, () => L.transact((doc) => void createTask(doc, { title: `t${i}` })));
await step("open after reload (open + sync)", async () => {
  const e = await ListEngine.open(adapter(), L.folder, me, TASKS_APP, { store });
  await e.sync();
});

console.log("-- offline-first (deferWrites, as the web app uses it)");
const store2 = new MemoryStore();
const opts = { store: store2, deferWrites: true };
const L2 = await step("create (until the list is usable)", () => ListEngine.create(adapter(), me, TASKS_APP, "Groceries", opts));
await step("  background flush after create", () => L2.flush());
for (let i = 0; i < 3; i++)
  await step(`add a task #${i + 1} (local)`, () => L2.transact((doc) => void createTask(doc, { title: `t${i}` })));
await step("  background flush of 3 tasks", () => L2.flush());
const L3 = await step("open after reload (from the store)", async () => {
  const e = await ListEngine.openLocal(adapter(), L2.folder, me, TASKS_APP, opts);
  if (!e) throw new Error("no local copy");
  return e;
});
await step("  background sync after open", () => L3.sync());
await step("open after reload, online (open)", () => ListEngine.open(adapter(), L2.folder, me, TASKS_APP, opts));
