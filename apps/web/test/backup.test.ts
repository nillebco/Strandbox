import type { AppDataStore } from "@strandbox/core";
import {
  addPrfWrap,
  bundleOf,
  generateIdentity,
  generateRecoveryKey,
  type IdentityFile,
  openIdentityWithPrf,
  openIdentityWithRecovery,
  removeWrap,
  sealIdentity,
  unsealIdentityWithRecovery,
} from "@strandbox/crypto";
import { describe, expect, it } from "vitest";
import { DifferentIdentityError, mergeIdentityFiles, syncIdentityBackup } from "../src/backup.js";

const prf = (n: number) => new Uint8Array(32).fill(n);
const ids = (f: IdentityFile) => f.wraps.map((w) => w.credential_id ?? w.kind);

async function fixture() {
  const id = await generateIdentity();
  const rk = generateRecoveryKey();
  const base = sealIdentity(bundleOf(id), [{ credentialId: "A", prfOutput: prf(1) }], rk);
  const { dek } = unsealIdentityWithRecovery(base, rk);
  return { id, rk, base, dek };
}

class MemoryAppData implements AppDataStore {
  readonly files = new Map<string, Uint8Array>();
  writes = 0;
  async read(name: string) {
    return this.files.get(name) ?? null;
  }
  async write(name: string, data: Uint8Array) {
    this.writes++;
    this.files.set(name, data);
  }
  json(name: string): IdentityFile {
    return JSON.parse(new TextDecoder().decode(this.files.get(name))) as IdentityFile;
  }
}

describe("identity backup merge rule", () => {
  it("takes the union of passkey wraps by credential id and keeps the bundle", async () => {
    const { base, dek, rk } = await fixture();
    const local = addPrfWrap(base, dek, { credentialId: "B", prfOutput: prf(2) });
    const remote = addPrfWrap(base, dek, { credentialId: "C", prfOutput: prf(3) });
    const m = mergeIdentityFiles(local, remote, dek, new Set());
    expect(ids(m.file)).toEqual(["A", "B", "C", "recovery"]);
    expect(m.file.ct).toBe(base.ct);
    expect(m.file.nonce).toBe(base.nonce);
    expect(m.localChanged).toBe(true);
    expect(m.remoteChanged).toBe(true);
    for (const [c, p] of [
      ["A", 1],
      ["B", 2],
      ["C", 3],
    ] as const)
      expect(openIdentityWithPrf(m.file, c, prf(p)).ed25519_seed).toBe(openIdentityWithRecovery(base, rk).ed25519_seed);
  });

  it("for a credential present on both sides, keeps this device's wrap", async () => {
    const { base, dek } = await fixture();
    // another device re-registered A with its own PRF output; this device keeps the wrap it can open
    const remote = addPrfWrap(base, dek, { credentialId: "A", prfOutput: prf(9) });
    const m = mergeIdentityFiles(base, remote, dek, new Set());
    expect(m.file.wraps[0]).toEqual(base.wraps[0]);
    expect(m.localChanged).toBe(false);
    expect(m.remoteChanged).toBe(true);
    // and the reverse: a wrap just replaced here wins over the remote one
    const local = addPrfWrap(base, dek, { credentialId: "A", prfOutput: prf(8) });
    const m2 = mergeIdentityFiles(local, base, dek, new Set());
    expect(openIdentityWithPrf(m2.file, "A", prf(8))).toBeTruthy();
    expect(m2.remoteChanged).toBe(true);
  });

  it("does not bring back a passkey removed on this device in this session", async () => {
    const { base, dek } = await fixture();
    const both = addPrfWrap(base, dek, { credentialId: "B", prfOutput: prf(2) });
    const local = removeWrap(both, "B");
    const m = mergeIdentityFiles(local, both, dek, new Set(["B"]));
    expect(ids(m.file)).toEqual(["A", "recovery"]);
    expect(m.localChanged).toBe(false);
    expect(m.remoteChanged).toBe(true);
    // without the session's memory of the removal, the union brings it back (documented limitation)
    expect(ids(mergeIdentityFiles(local, both, dek, new Set()).file)).toEqual(["A", "B", "recovery"]);
  });

  it("reports nothing to do when both sides hold the same wraps", async () => {
    const { base, dek } = await fixture();
    const m = mergeIdentityFiles(base, structuredClone(base), dek, new Set());
    expect(m.localChanged).toBe(false);
    expect(m.remoteChanged).toBe(false);
  });

  it("refuses a remote file of another identity", async () => {
    const { base, dek } = await fixture();
    const other = sealIdentity(bundleOf(await generateIdentity()), [], generateRecoveryKey());
    expect(() => mergeIdentityFiles(base, other, dek, new Set())).toThrow(DifferentIdentityError);
  });
});

describe("identity backup sync", () => {
  it("writes the file when the app data folder has none", async () => {
    const { base, dek } = await fixture();
    const store = new MemoryAppData();
    const r = await syncIdentityBackup(store, base, dek, new Set());
    expect(r).toEqual(base);
    expect(store.json("identity.enc")).toEqual(base);
  });

  it("merges with the remote copy and writes back only when it differs", async () => {
    const { base, dek } = await fixture();
    const store = new MemoryAppData();
    const remote = addPrfWrap(base, dek, { credentialId: "C", prfOutput: prf(3) });
    await store.write("identity.enc", new TextEncoder().encode(JSON.stringify(remote)));
    store.writes = 0;
    const local = addPrfWrap(base, dek, { credentialId: "B", prfOutput: prf(2) });
    const r = await syncIdentityBackup(store, local, dek, new Set());
    expect(ids(r)).toEqual(["A", "B", "C", "recovery"]);
    expect(ids(store.json("identity.enc"))).toEqual(["A", "B", "C", "recovery"]);
    expect(store.writes).toBe(1);
    await syncIdentityBackup(store, r, dek, new Set());
    expect(store.writes).toBe(1);
  });

  it("never overwrites the backup of another identity", async () => {
    const { base, dek } = await fixture();
    const store = new MemoryAppData();
    const other = sealIdentity(bundleOf(await generateIdentity()), [], generateRecoveryKey());
    const bytes = new TextEncoder().encode(JSON.stringify(other));
    await store.write("identity.enc", bytes);
    await expect(syncIdentityBackup(store, base, dek, new Set())).rejects.toThrow(DifferentIdentityError);
    expect(store.files.get("identity.enc")).toBe(bytes);
  });
});
