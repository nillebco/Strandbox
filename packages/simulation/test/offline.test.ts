/**
 * Offline-first engine (docs/proposals/0004): open from the local store without any adapter call, local writes that
 * are flushed later and idempotently, parallel reads. TypeScript only (engine options); the bytes are format v2.
 */
import { type FileMeta, type FolderRef, ListEngine, MemoryStore, type StorageAdapter, type WriteCondition } from "@strandbox/core";
import { canonicalState, createTask, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { type Actor, actor, MemoryCloud } from "../src/helpers.js";
import { KV_APP, kvPut } from "../src/kv.js";

const titles = (e: ListEngine) =>
  Object.values(canonicalState(e.doc).tasks)
    .map((t) => t.title as string)
    .sort();
const add = (e: ListEngine, title: string) => e.transact((d) => void createTask(d, { title }));
const logPath = (a: Actor) => `log/${a.me.device.deviceId}.jsonl`;
const lines = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b).split("\n").filter(Boolean).length : 0);

class NetworkDown extends Error {
  constructor() {
    super("network down");
  }
}

/** Wraps an adapter: can go offline (every call throws), lose a write before or after it lands, and counts calls. */
class Flaky implements StorageAdapter {
  offline = false;
  /** "before": the next write throws without landing; "after": it lands, then throws (lost response). */
  failNextWrite: "before" | "after" | null = null;
  calls = 0;
  reading = 0;
  maxReading = 0;
  constructor(readonly inner: StorageAdapter) {}
  get provider() {
    return this.inner.provider;
  }
  get capabilities() {
    return this.inner.capabilities;
  }
  private gate() {
    this.calls++;
    if (this.offline) throw new NetworkDown();
  }
  async conflictCopies(folder: FolderRef) {
    this.gate();
    return (await this.inner.conflictCopies?.(folder)) ?? [];
  }
  async account() {
    this.gate();
    return this.inner.account();
  }
  async pickFolder() {
    this.gate();
    return this.inner.pickFolder();
  }
  async createFolder(name: string, hints?: { listId?: string }) {
    this.gate();
    return this.inner.createFolder(name, hints);
  }
  async list(folder: FolderRef, path: string) {
    this.gate();
    return this.inner.list(folder, path);
  }
  async remove(folder: FolderRef, path: string, cond?: { ifRev: string }) {
    this.gate();
    return this.inner.remove(folder, path, cond);
  }
  async read(file: { folder: FolderRef; path: string }) {
    this.gate();
    this.reading++;
    this.maxReading = Math.max(this.maxReading, this.reading);
    try {
      await new Promise((r) => setTimeout(r, 1));
      return await this.inner.read(file);
    } finally {
      this.reading--;
    }
  }
  async write(folder: FolderRef, path: string, data: Uint8Array, cond?: string | WriteCondition): Promise<FileMeta> {
    this.gate();
    const f = this.failNextWrite;
    this.failNextWrite = null;
    if (f === "before") throw new NetworkDown();
    const m = await this.inner.write(folder, path, data, cond);
    if (f === "after") throw new NetworkDown();
    return m;
  }
  async share(folder: FolderRef, email: string) {
    this.gate();
    return this.inner.share(folder, email);
  }
  async unshare(folder: FolderRef, email: string) {
    this.gate();
    return this.inner.unshare(folder, email);
  }
  watch() {
    return null;
  }
  appData() {
    return this.inner.appData();
  }
  async listAccess(folder: FolderRef) {
    this.gate();
    return this.inner.listAccess(folder);
  }
}

/** Alice creates a list (deferred writes, persistent store) and admits Bob. */
async function setup(app = TASKS_APP) {
  const cloud = new MemoryCloud();
  const alice = await actor(cloud, "alice");
  const bob = await actor(cloud, "bob");
  const net = new Flaky(alice.adapter);
  const store = new MemoryStore();
  const A = await ListEngine.create(net, alice.me, app, "Home", { store, deferWrites: true });
  await A.flush();
  await A.invite(bob.adapter.acct.email);
  const B = await ListEngine.open(bob.adapter, A.folder, bob.me, app);
  await A.sync();
  await A.admitPending();
  await B.sync();
  return { cloud, alice, bob, net, store, A, B, folder: A.folder };
}

describe("open from the local store", () => {
  it("opens with an adapter that throws on every call: same document, members and epoch", async () => {
    const { alice, net, store, A, folder } = await setup();
    await add(A, "milk");
    await add(A, "eggs");
    await A.sync();
    net.offline = true;
    const calls = net.calls;
    const O = await ListEngine.openLocal(net, folder, alice.me, TASKS_APP, { store, deferWrites: true });
    if (!O) throw new Error("no local copy");
    expect(net.calls).toBe(calls); // not a single adapter call
    expect(titles(O)).toEqual(["eggs", "milk"]);
    expect(O.listName()).toBe("Home");
    expect(O.epoch).toBe(A.epoch);
    expect(O.report().active).toEqual(A.report().active);
    expect(O.pendingLines()).toBe(0);
  });

  it("returns null when this device has no local copy of the list", async () => {
    const { bob, folder } = await setup();
    expect(await ListEngine.openLocal(bob.adapter, folder, bob.me, TASKS_APP, { store: new MemoryStore() })).toBeNull();
  });

  it("works for another domain too (kvnotes)", async () => {
    const { alice, net, store, A, folder } = await setup(KV_APP);
    await A.transact((d) => kvPut(d, "k", "v"));
    await A.flush();
    net.offline = true;
    const O = await ListEngine.openLocal(net, folder, alice.me, KV_APP, { store });
    expect(O?.state().entries).toEqual({ k: "v" });
  });
});

describe("offline writes and flush", () => {
  it("transacts offline without any adapter call, then flushes the pending lines in order", async () => {
    const { cloud, alice, net, A, B, folder } = await setup();
    net.offline = true;
    const calls = net.calls;
    await add(A, "one");
    await add(A, "two");
    await add(A, "three");
    expect(net.calls).toBe(calls);
    expect(titles(A)).toEqual(["one", "three", "two"]);
    expect(A.pendingLines()).toBe(3);
    await expect(A.flush()).rejects.toBeInstanceOf(NetworkDown);
    expect(A.pendingLines()).toBe(3);

    net.offline = false;
    expect(await A.flush()).toBe(3);
    expect(A.pendingLines()).toBe(0);
    expect(lines(cloud.rawFiles(folder.id).get(logPath(alice))?.data)).toBeGreaterThanOrEqual(4);
    const r = await B.sync();
    expect(r.issues).toEqual([]);
    expect(titles(B)).toEqual(["one", "three", "two"]);
    expect((await A.sync()).issues).toEqual([]);
  });

  it("a flush that fails before the upload is retried with the same content", async () => {
    const { net, A, B } = await setup();
    await add(A, "a");
    net.failNextWrite = "before";
    await expect(A.flush()).rejects.toBeInstanceOf(NetworkDown);
    expect(A.pendingLines()).toBe(1);
    await add(A, "b");
    expect(await A.flush()).toBe(2);
    expect((await B.sync()).issues).toEqual([]);
    expect(titles(B)).toEqual(["a", "b"]);
  });

  it("a flush whose upload landed but whose response was lost recovers without rewriting or breaking the chain", async () => {
    const { cloud, alice, net, A, B, folder } = await setup();
    await add(A, "a");
    net.failNextWrite = "after";
    await expect(A.flush()).rejects.toBeInstanceOf(NetworkDown);
    const landed = cloud.rawFiles(folder.id).get(logPath(alice))?.rev;
    await add(A, "b");
    expect(await A.flush()).toBe(1); // only "b" was still missing on the storage
    expect(cloud.rawFiles(folder.id).get(logPath(alice))?.rev).not.toBe(landed);
    const r = await A.sync();
    expect(r.issues).toEqual([]);
    expect(r.repaired).toEqual([]);
    expect((await B.sync()).issues).toEqual([]);
    expect(titles(B)).toEqual(["a", "b"]);
  });

  it("recovers when the storage already holds every pending line (nothing to upload)", async () => {
    const { cloud, alice, net, store, A, folder } = await setup();
    await add(A, "a");
    // the lines reach the storage some other way (e.g. a previous tab of this device uploaded them)
    const local = (await store.get(`raw/${logPath(alice)}`)) as Uint8Array;
    cloud.tamper(folder.id, logPath(alice), local);
    const rev = cloud.rawFiles(folder.id).get(logPath(alice))?.rev;
    const writes = net.calls;
    expect(await A.flush()).toBe(0);
    expect(net.calls - writes).toBeLessThanOrEqual(4);
    expect(cloud.rawFiles(folder.id).get(logPath(alice))?.rev).toBe(rev);
    expect(A.pendingLines()).toBe(0);
    expect((await A.sync()).issues).toEqual([]);
  });

  it("pending lines are not reported as truncation; a real truncation of uploaded lines still is, and is repaired", async () => {
    const { cloud, alice, net, A, folder } = await setup();
    await add(A, "uploaded");
    await A.flush();
    const uploaded = cloud.rawFiles(folder.id).get(logPath(alice))?.data as Uint8Array;
    net.offline = true;
    await add(A, "pending");
    net.offline = false;
    // remote = uploaded prefix: not an issue, just pending (sync flushes it)
    let r = await A.sync();
    expect(r.issues).toEqual([]);
    expect(r.repaired).toEqual([]);
    expect(A.pendingLines()).toBe(0);
    // now someone removes the last uploaded line: that is a truncation
    cloud.tamper(folder.id, logPath(alice), uploaded);
    r = await A.sync();
    expect(r.issues.map((i) => i.reason)).toEqual(["file truncated"]);
    expect(r.repaired).toEqual([logPath(alice)]);
    expect((await A.sync()).issues).toEqual([]);
  });

  it("offline writes survive a restart: reopened from the store, then flushed", async () => {
    const { alice, net, store, A, B, folder } = await setup();
    net.offline = true;
    await add(A, "before restart");
    const O = await ListEngine.openLocal(net, folder, alice.me, TASKS_APP, { store, deferWrites: true });
    if (!O) throw new Error("no local copy");
    expect(O.pendingLines()).toBe(1);
    await add(O, "after restart");
    expect(O.pendingLines()).toBe(2);
    net.offline = false;
    await O.sync();
    expect(O.pendingLines()).toBe(0);
    await B.sync();
    expect(titles(B)).toEqual(["after restart", "before restart"]);
  });

  it("two members converge after one of them wrote offline while the other wrote online", async () => {
    const { net, A, B } = await setup();
    net.offline = true;
    await add(A, "alice offline 1");
    await add(A, "alice offline 2");
    await add(B, "bob online");
    await B.sync();
    expect(titles(B)).toEqual(["bob online"]);
    net.offline = false;
    await A.sync(); // downloads Bob's line, then flushes Alice's
    await B.sync();
    expect(titles(A)).toEqual(["alice offline 1", "alice offline 2", "bob online"]);
    expect(canonicalState(A.doc)).toEqual(canonicalState(B.doc));
    expect(A.report().issues).toEqual([]);
    expect(B.report().issues).toEqual([]);
  });

  it("refuses an offline write while a merge is pending (FORMAT.md § 8.4) instead of writing first", async () => {
    const { A } = await setup();
    // simulate an engine that sees no current epoch
    (A as unknown as { ms: { current: string | null } }).ms.current = null;
    await expect(add(A, "x")).rejects.toThrow(/merge is pending/);
    expect(A.pendingLines()).toBe(0);
  });

  it("without deferWrites, transact still writes immediately (Python-compatible behaviour)", async () => {
    const cloud = new MemoryCloud();
    const alice = await actor(cloud, "alice");
    const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "L");
    await add(A, "x");
    expect(A.pendingLines()).toBe(0);
    expect(lines(cloud.rawFiles(A.folder.id).get(logPath(alice))?.data)).toBe(2);
  });
});

describe("parallel reads", () => {
  it("downloads changed files concurrently, at most 6 at a time", async () => {
    const cloud = new MemoryCloud();
    const owner = await actor(cloud, "owner");
    const others = await Promise.all(Array.from({ length: 8 }, (_, i) => actor(cloud, `m${i}`)));
    const O = await ListEngine.create(owner.adapter, owner.me, TASKS_APP, "Big");
    for (const o of others) {
      await O.invite(o.adapter.acct.email);
      const E = await ListEngine.open(o.adapter, O.folder, o.me, TASKS_APP);
      await O.sync();
      await O.admitPending();
      await E.sync();
      await add(E, o.name);
    }
    const net = new Flaky(owner.adapter);
    const fresh = await ListEngine.open(net, O.folder, owner.me, TASKS_APP);
    expect(titles(fresh)).toHaveLength(8);
    expect(net.maxReading).toBeGreaterThan(1);
    expect(net.maxReading).toBeLessThanOrEqual(6);
  });

  it("a read error during a sync leaves the engine usable", async () => {
    const { net, A } = await setup();
    net.offline = true;
    await expect(A.sync()).rejects.toBeInstanceOf(NetworkDown);
    await add(A, "still works");
    expect(titles(A)).toEqual(["still works"]);
    net.offline = false;
    await A.sync();
    expect(A.pendingLines()).toBe(0);
  });
});
