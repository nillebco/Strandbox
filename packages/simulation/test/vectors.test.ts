/** Format v2 test vectors shared by TS and Python (test-vectors/v2/). */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AppSpec,
  buildCheckpointLine,
  buildManifest,
  buildMembershipEntry,
  buildOpLine,
  decryptListName,
  genesisPrev,
  hashLine,
  initialCursor,
  ListEngine,
  type MembershipOp,
  parseManifest,
  UnsupportedAppError,
  validateLogFile,
  verifyManifest,
} from "@strandbox/core";
import {
  canonicalize,
  deviceFromSeed,
  fromB64,
  fromHex,
  genesisEpochId,
  h2,
  hex,
  identityFromSecrets,
  keyId,
  mergeEpochId,
  rotateEpochId,
  unwrapEpochKey,
} from "@strandbox/crypto";
import { MemoryCloud } from "@strandbox/storage-memory";
import { TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { readDirSnapshot } from "../src/fsbridge.js";
import { KV_APP } from "../src/kv.js";

const VEC = join(import.meta.dirname, "..", "..", "..", "test-vectors", "v2");
// biome-ignore lint/suspicious/noExplicitAny: JSON vectors
const P: any = JSON.parse(readFileSync(join(VEC, "primitives.json"), "utf8"));
const L: string = P.list_id;
const ident = await identityFromSecrets(P.identity.age_identity, fromHex(P.identity.ed_seed_hex));
const dev = deviceFromSeed(fromHex(P.identity.device_seed_hex));
const APPS: Record<string, AppSpec> = { tasks: TASKS_APP, kvnotes: KV_APP };

describe("v2 primitive vectors (identical TS ↔ Python)", () => {
  it("tagged hashes, key ids, epoch ids, genesis", () => {
    for (const c of P.h2) expect(hex(h2(c.tag, c.obj))).toBe(c.hex);
    for (const c of P.key_id) expect(keyId(fromHex(c.key_hex))).toBe(c.key_id);
    const e = P.epoch_ids;
    expect(genesisEpochId(L)).toBe(e.genesis);
    expect(rotateEpochId(L, e.rotate.parent, e.rotate.entry)).toBe(e.rotate.id);
    expect(mergeEpochId(L, [...e.merge.parents].reverse())).toBe(e.merge.id);
    expect(genesisPrev("log", L, P.genesis_prev.device_id)).toBe(P.genesis_prev.log);
    expect(genesisPrev("membership", L, P.genesis_prev.device_id)).toBe(P.genesis_prev.membership);
  });
  it("operation and checkpoint lines, membership entries, manifest: byte for byte", () => {
    const c = P.op_line;
    const op = buildOpLine({
      listId: L,
      device: dev,
      epoch: c.epoch,
      seq: c.seq,
      prev: c.prev,
      ts: c.ts,
      key: fromHex(c.key_hex),
      payload: fromB64(c.payload_b64),
      nonce: fromHex(c.nonce_hex),
    });
    expect(op).toBe(c.raw);
    const k = P.checkpoint_line;
    const cp = buildCheckpointLine({ device: dev, seq: k.seq, prev: k.prev, ts: k.ts, heads: k.heads });
    expect(cp).toBe(k.raw);
    const r = validateLogFile(new TextEncoder().encode(`${op}\n${cp}\n`), initialCursor("log", L, dev.deviceId), dev.pub);
    expect(r.issue).toBeUndefined();
    let last = "";
    for (const m of P.membership_entry) {
      expect(
        canonicalize(buildMembershipEntry(ident, { seq: m.seq, prev: m.prev, ts: m.ts, epoch: m.epoch, v: 2 }, m.op as MembershipOp)),
      ).toBe(m.raw);
      if (m.op.op === "rotate") last = rotateEpochId(L, m.epoch, hashLine(m.raw));
    }
    expect(last).toBe(P.rotate_epoch);
    const m = P.manifest;
    expect(canonicalize(buildManifest(ident, L, m.created, m.name, fromHex(m.key_hex), m.app, fromHex(m.nonce_hex), 2))).toBe(m.raw);
    const parsed = parseManifest(JSON.parse(m.raw));
    expect(verifyManifest(parsed, ident.edPub)).toBe(true);
    expect(decryptListName(parsed, fromHex(m.key_hex))).toBe(m.name);
    expect(verifyManifest({ ...parsed, app: { id: "kvnotes", schema: 1 } }, ident.edPub)).toBe(false);
  });
  it("key envelope", async () => {
    const k = P.key_envelope;
    const { key, by } = await unwrapEpochKey(ident, fromB64(k.age_b64), { listId: L, epoch: k.epoch, kid: k.kid }, () => ident.edPub);
    expect([hex(key), by]).toEqual([k.key_hex, ident.memberId]);
    await expect(
      unwrapEpochKey(ident, fromB64(k.age_b64), { listId: L, epoch: k.epoch, kid: "k_aaaaaaaaaaaaaaaa" }, () => ident.edPub),
    ).rejects.toThrow();
  });
});

async function readList(name: string, reader: string, app?: AppSpec) {
  const secrets = JSON.parse(readFileSync(join(VEC, "lists", `${name}.secrets.json`), "utf8"));
  const s = secrets.members[reader];
  const cloud = new MemoryCloud();
  const adapter = cloud.addAccount({ accountId: s.accountId, email: s.email });
  const folder = cloud.loadFolder(name, readDirSnapshot(join(VEC, "lists", name)));
  const before = new Map([...cloud.rawFiles(folder.id)].map(([p, f]) => [p, f.rev]));
  const me = {
    identity: await identityFromSecrets(s.age_identity, fromB64(s.ed25519_seed)),
    device: deviceFromSeed(fromB64(s.device_seed)),
  };
  const e = await ListEngine.open(adapter, folder, me, app ?? (APPS[secrets.app.id] as AppSpec));
  expect(e.listId).toBe(secrets.list_id);
  return { e, unchanged: () => expect(new Map([...cloud.rawFiles(folder.id)].map(([p, f]) => [p, f.rev]))).toEqual(before) };
}
const expected = (name: string) => JSON.parse(readFileSync(join(VEC, "lists", `${name}.expected.json`), "utf8"));

describe("v2 frozen lists (interoperability)", () => {
  for (const name of ["ts-written", "py-written", "tampered", "kv-ts-written", "kv-py-written"])
    for (const reader of ["alice", "bob"])
      it(`${name} read by ${reader}`, async () => {
        const { e, unchanged } = await readList(name, reader);
        const r = await e.sync();
        const x = expected(name);
        expect(r.issues).toEqual(x.issues);
        expect([r.epoch, r.heads, r.owner, r.active]).toEqual([x.epoch, x.heads, x.owner, x.active]);
        expect(canonicalize(e.state())).toBe(canonicalize(x.state));
        unchanged(); // reading writes nothing
      });
  it("the frozen task lists show the v2 cases: owner transferred, removal without and with rotation, merged rotations", () => {
    for (const name of ["ts-written", "py-written"]) {
      const x = expected(name);
      const secrets = JSON.parse(readFileSync(join(VEC, "lists", `${name}.secrets.json`), "utf8")).members;
      expect(x.issues.map((i: { reason: string }) => i.reason).sort()).toEqual(["beyond rotation cutoff", "not signed by the owner"]);
      expect(x.owner).toBe(secrets.bob.member_id);
      expect(x.active).toEqual([secrets.alice.member_id, secrets.bob.member_id].sort());
      expect(x.heads).toEqual([x.epoch]);
      expect(readdirSync(join(VEC, "lists", name, "keys", x.epoch))).toHaveLength(2);
      const titles = Object.values(x.state.tasks as Record<string, { title: string }>).map((t) => t.title);
      expect(titles).toContain("from carol, after her removal (no rotation)");
      expect(titles).not.toContain("from carol, after the rotation");
    }
  });
  it("refuses an unknown application or schema before writing anything", async () => {
    await expect(readList("kv-py-written", "alice", TASKS_APP)).rejects.toBeInstanceOf(UnsupportedAppError);
    await expect(readList("py-written", "bob", { ...TASKS_APP, schema: 2 })).rejects.toThrow(/unsupported schema/);
  });
});
