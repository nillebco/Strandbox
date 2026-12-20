import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AppSpec, UnsupportedAppError, ListEngine as V2Engine, v1 } from "@strandbox/core";
import {
  addPrfWrap,
  aeadSeal,
  b64,
  canonicalize,
  deviceFromSeed,
  fingerprint,
  fromB64,
  fromHex,
  hex,
  type IdentityFile,
  identityFromBundle,
  identityFromSecrets,
  kekFromPrf,
  kekFromRecovery,
  memberIdFromPub,
  openIdentityWithPrf,
  openIdentityWithRecovery,
  PRF_SALT,
  recoveryKeyFromPhrase,
  recoveryKeyToPhrase,
  removeWrap,
  signObject,
  ulid,
  unsealIdentityWithRecovery,
  utf8,
} from "@strandbox/crypto";
import { MemoryCloud } from "@strandbox/storage-memory";
import { canonicalState, TASKS_APP } from "@strandbox/tasks";
import * as age from "age-encryption";
import { describe, expect, it } from "vitest";
import { readDirSnapshot } from "../src/fsbridge.js";
import { KV_APP } from "../src/kv.js";

const { buildLogLine, buildMemberDoc, buildMembershipEntry, decryptListName, genesisPrev, ListEngine, parseManifest, verifyManifest } = v1;
type MembershipOp = v1.MembershipOp;
const VEC = join(import.meta.dirname, "..", "..", "..", "test-vectors", "v1");
// biome-ignore lint/suspicious/noExplicitAny: JSON vectors
const P: any = JSON.parse(readFileSync(join(VEC, "primitives.json"), "utf8"));

describe("v1 primitive vectors (identical TS ↔ Python)", () => {
  it("JCS, KDF, recovery phrase", () => {
    for (const c of P.jcs) expect(canonicalize(c.input)).toBe(c.output);
    expect(hex(PRF_SALT)).toBe(P.prf_salt_hex);
    for (const c of P.kek_from_prf) expect(hex(kekFromPrf(fromHex(c.prf_hex)))).toBe(c.kek_hex);
    for (const c of P.kek_from_recovery) expect(hex(kekFromRecovery(fromHex(c.recovery_hex)))).toBe(c.kek_hex);
    for (const c of P.recovery_phrase) {
      expect(recoveryKeyToPhrase(fromHex(c.entropy_hex))).toBe(c.phrase);
      expect(hex(recoveryKeyFromPhrase(c.phrase))).toBe(c.entropy_hex);
    }
  });
  it("identifiers, ULID, AEAD, signature, fingerprint", () => {
    for (const c of P.ids) {
      const d = deviceFromSeed(fromHex(c.seed_hex));
      expect([b64(d.pub), memberIdFromPub(d.pub), d.deviceId]).toEqual([c.ed25519_pub_b64, c.member_id, c.device_id]);
    }
    for (const c of P.ulid) expect(ulid(c.now_ms, fromHex(c.rnd_hex))).toBe(c.ulid);
    for (const c of P.aead)
      expect(b64(aeadSeal(fromHex(c.key_hex), fromHex(c.nonce_hex), utf8(c.pt_utf8), utf8(c.aad_utf8)))).toBe(c.ct_b64);
    for (const c of P.signature) expect(signObject(c.kind, c.object, fromHex(c.seed_hex)).sig).toBe(c.sig);
    for (const c of P.fingerprint) expect(fingerprint(fromB64(c.ed25519_pub_b64), c.age_recipient)).toEqual(c.words);
    expect(genesisPrev("log", P.genesis_prev.list_id, P.genesis_prev.device_id)).toBe(P.genesis_prev.log);
  });
  it("log lines, membership entries and member document, byte for byte", async () => {
    for (const c of P.log_line) {
      const { raw } = buildLogLine({
        listId: c.list_id,
        device: deviceFromSeed(fromHex(c.device_seed_hex)),
        epoch: c.epoch,
        seq: c.seq,
        prev: c.prev,
        ts: c.ts,
        key: fromHex(c.key_hex),
        payload: fromB64(c.payload_b64),
        nonce: fromHex(c.nonce_hex),
      });
      expect(raw).toBe(c.raw);
    }
    for (const c of P.membership_entry) {
      const id = await identityFromSecrets(c.age_identity, fromHex(c.ed_seed_hex));
      expect(canonicalize(buildMembershipEntry(id, { seq: c.seq, prev: c.prev, ts: c.ts, epoch: c.epoch }, c.op as MembershipOp))).toBe(
        c.raw,
      );
    }
    const m = P.member_doc;
    const id = await identityFromSecrets(m.age_identity, fromHex(m.ed_seed_hex));
    expect(canonicalize(buildMemberDoc(id, m.accounts, m.devices))).toBe(m.raw);
  });
  it("identity.enc and age", async () => {
    const v = P.identity_enc;
    const b1 = openIdentityWithRecovery(v.file as IdentityFile, fromHex(v.recovery_hex));
    const b2 = openIdentityWithPrf(v.file as IdentityFile, v.prf.credential_id, fromHex(v.prf.prf_hex));
    expect((await identityFromBundle(b1)).memberId).toBe(v.member_id);
    expect((await identityFromBundle(b2)).memberId).toBe(v.member_id);
    const a = JSON.parse(readFileSync(join(VEC, "age_py_to_ts.json"), "utf8"));
    expect(await age.identityToRecipient(a.identity)).toBe(a.recipient);
    const d = new age.Decrypter();
    d.addIdentity(a.identity);
    expect(b64(await d.decrypt(fromB64(a.ciphertext_b64)))).toBe(a.plaintext_b64);
  });
  it("identity.enc vector: a passkey added later opens it, the existing wraps still do", async () => {
    const v = P.identity_enc;
    const file = v.file as IdentityFile;
    const { dek } = unsealIdentityWithRecovery(file, fromHex(v.recovery_hex));
    const more = addPrfWrap(file, dek, { credentialId: "added-later", prfOutput: new Uint8Array(32).fill(0x5a) });
    expect(more.ct).toBe(file.ct);
    for (const b of [
      openIdentityWithPrf(more, "added-later", new Uint8Array(32).fill(0x5a)),
      openIdentityWithPrf(more, v.prf.credential_id, fromHex(v.prf.prf_hex)),
      openIdentityWithRecovery(more, fromHex(v.recovery_hex)),
      openIdentityWithRecovery(removeWrap(more, v.prf.credential_id), fromHex(v.recovery_hex)),
    ])
      expect((await identityFromBundle(b)).memberId).toBe(v.member_id);
  });
});

const APPS: Record<string, AppSpec> = { tasks: TASKS_APP, kvnotes: KV_APP };

async function readList(name: string, reader: string, app?: AppSpec) {
  const secrets = JSON.parse(readFileSync(join(VEC, "lists", `${name}.secrets.json`), "utf8"));
  const s = secrets.members[reader];
  const cloud = new MemoryCloud();
  const adapter = cloud.addAccount({ accountId: s.accountId, email: s.email });
  const folder = cloud.loadFolder(name, readDirSnapshot(join(VEC, "lists", name)));
  const me = {
    identity: await identityFromSecrets(s.age_identity, fromB64(s.ed25519_seed)),
    device: deviceFromSeed(fromB64(s.device_seed)),
  };
  const e = await ListEngine.open(adapter, folder, me, app ?? (APPS[secrets.app.id] as AppSpec));
  expect(e.listId).toBe(secrets.list_id);
  return e;
}
const expected = (name: string) => readFileSync(join(VEC, "lists", `${name}.expected-state.json`), "utf8").trim();

describe("v1 reader: application check", () => {
  it("refuses a list whose app id is unknown, before writing anything", async () => {
    await expect(readList("kv-py-written", "alice", TASKS_APP)).rejects.toBeInstanceOf(UnsupportedAppError);
    await expect(readList("ts-written", "alice", KV_APP)).rejects.toThrow(/unknown application/);
  });
  it("refuses a list whose schema version is unknown", async () => {
    await expect(readList("py-written", "bob", { ...TASKS_APP, schema: 2 })).rejects.toThrow(/unsupported schema/);
  });
  it("manifest vector: app is covered by the creator's signature", () => {
    const v = P.manifest;
    const m = parseManifest(JSON.parse(v.raw));
    expect(m.app).toEqual({ id: "tasks", schema: 1 });
    expect(verifyManifest(m, fromB64(v.ed25519_pub_b64))).toBe(true);
    expect(decryptListName(m, fromHex(v.key_hex))).toBe(v.name);
    expect(verifyManifest({ ...m, app: { id: "kvnotes", schema: 1 } }, fromB64(v.ed25519_pub_b64))).toBe(false);
    expect(verifyManifest({ ...m, app: { id: "tasks", schema: 2 } }, fromB64(v.ed25519_pub_b64))).toBe(false);
  });
});

describe("v1 frozen lists stay readable (read-only reader)", () => {
  for (const name of ["ts-written", "py-written", "kv-ts-written", "kv-py-written"])
    for (const reader of ["alice", "bob"])
      it(`${name} read by ${reader}`, async () => {
        const e = await readList(name, reader);
        const r = await e.sync();
        expect(r.issues).toEqual([]);
        expect(r.epoch).toBe(name.startsWith("kv-") ? 1 : 2);
        expect(r.active).toHaveLength(2);
        expect(canonicalize(e.state())).toBe(expected(name));
      });
  it("the v1 reader never writes, and the v2 engine refuses a v1 list", async () => {
    const e = await readList("ts-written", "alice");
    await expect(e.transact(() => {})).rejects.toThrow(/read-only/);
    await expect(e.invite("x@example.com")).rejects.toThrow(/read-only/);
    const secrets = JSON.parse(readFileSync(join(VEC, "lists", "ts-written.secrets.json"), "utf8")).members.alice;
    const cloud = new MemoryCloud();
    const adapter = cloud.addAccount({ accountId: secrets.accountId, email: secrets.email });
    const folder = cloud.loadFolder("x", readDirSnapshot(join(VEC, "lists", "ts-written")));
    const me = {
      identity: await identityFromSecrets(secrets.age_identity, fromB64(secrets.ed25519_seed)),
      device: deviceFromSeed(fromB64(secrets.device_seed)),
    };
    await expect(V2Engine.open(adapter, folder, me, TASKS_APP)).rejects.toThrow(/read-only, open it with the v1 reader/);
  });
  it("tampered list: line rejected, same state and same issues as Python", async () => {
    const e = await readList("tampered", "alice");
    const r = await e.sync();
    expect(r.issues).toEqual(JSON.parse(readFileSync(join(VEC, "lists", "tampered.expected-issues.json"), "utf8")));
    expect(canonicalize(canonicalState(e.doc))).toBe(expected("tampered"));
  });
});
