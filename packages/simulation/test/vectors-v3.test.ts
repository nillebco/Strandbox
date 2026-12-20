/** Format v3 test vectors shared by TS and Python (test-vectors/v3/). Mirrors python/tests/test_vectors_v3.py. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AppSpec,
  buildManifest,
  buildMemberDoc,
  buildMembershipEntry,
  hashLine,
  ListEngine,
  type MemberAccount,
  type MemberDevice,
  type MembershipOp,
  parseManifest,
  validateMemberDoc,
  verifyManifest,
} from "@strandbox/core";
import {
  type ArchiveEnvelope,
  archiveId,
  canonicalize,
  deviceFromSeed,
  emailDigest,
  fromB64,
  fromHex,
  identityFromSecrets,
  openArchive,
  rotateEpochId,
  sealArchive,
  utf8,
} from "@strandbox/crypto";
import { MemoryCloud } from "@strandbox/storage-memory";
import { TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { readDirSnapshot } from "../src/fsbridge.js";
import { KV_APP } from "../src/kv.js";

const VEC = join(import.meta.dirname, "..", "..", "..", "test-vectors", "v3");
// biome-ignore lint/suspicious/noExplicitAny: JSON vectors
const P: any = JSON.parse(readFileSync(join(VEC, "primitives.json"), "utf8"));
const L: string = P.list_id;
const ident = await identityFromSecrets(P.identity.age_identity, fromHex(P.identity.ed_seed_hex));
const APPS: Record<string, AppSpec> = { tasks: TASKS_APP, kvnotes: KV_APP };
const EMAIL = /[a-z0-9._-]+@example\.com/i;
const LISTS = ["ts-written", "py-written", "tampered", "kv-ts-written", "kv-py-written", "upgraded-ts", "upgraded-py"];

describe("v3 primitive vectors (identical TS ↔ Python)", () => {
  it("email digests", () => {
    for (const c of P.email_digest) expect(emailDigest(c.list_id, c.email)).toBe(c.digest);
    const d = P.email_digest.map((c: { digest: string }) => c.digest);
    expect(d[0]).toBe(d[1]);
    expect(d[2]).not.toBe(d[3]); // ASCII case only
  });
  it("v3 entries, manifest, version 2 member document and archive: byte for byte", () => {
    let last = "";
    for (const m of P.membership_entry) {
      const raw = canonicalize(buildMembershipEntry(ident, { seq: m.seq, prev: m.prev, ts: m.ts, epoch: m.epoch }, m.op as MembershipOp));
      expect(raw).toBe(m.raw);
      if (m.op.op === "rotate") last = rotateEpochId(L, m.epoch, hashLine(m.raw));
    }
    expect(last).toBe(P.rotate_epoch);
    const m = P.manifest;
    expect(canonicalize(buildManifest(ident, L, m.created, m.name, fromHex(m.key_hex), m.app, fromHex(m.nonce_hex)))).toBe(m.raw);
    expect(verifyManifest(parseManifest(JSON.parse(m.raw)), ident.edPub)).toBe(true);
    const doc = JSON.parse(P.member_doc.raw) as { accounts: MemberAccount[]; devices: MemberDevice[] };
    expect(canonicalize(buildMemberDoc(ident, doc.accounts, doc.devices))).toBe(P.member_doc.raw);
    expect(validateMemberDoc(doc, ident.memberId).accounts[0]).toMatchObject({ email_h: emailDigest(L, "alice@example.com") });
    const a = P.archive;
    expect(new TextDecoder().decode(openArchive(fromHex(a.key_hex), JSON.parse(a.raw) as ArchiveEnvelope))).toBe(a.plain);
    const resealed = sealArchive(fromHex(a.key_hex), { listId: L, epoch: a.epoch, kid: a.kid }, utf8(a.plain), fromHex(a.nonce_hex));
    expect(canonicalize(resealed)).toBe(a.raw);
    expect(archiveId(utf8(a.raw))).toBe(a.archive_id);
  });
});

describe("v3 frozen lists (interoperability)", () => {
  for (const name of LISTS)
    for (const reader of ["alice", "bob"])
      it(`${name} read by ${reader}`, async () => {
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
        const e = await ListEngine.open(adapter, folder, me, APPS[secrets.app.id] as AppSpec);
        const r = await e.sync();
        const x = JSON.parse(readFileSync(join(VEC, "lists", `${name}.expected.json`), "utf8"));
        expect(r.issues).toEqual(x.issues);
        expect([r.epoch, r.heads, r.owner, r.active, r.format]).toEqual([x.epoch, x.heads, x.owner, x.active, 3]);
        expect(canonicalize(e.state())).toBe(canonicalize(x.state));
        expect(new Map([...cloud.rawFiles(folder.id)].map(([p, f]) => [p, f.rev]))).toEqual(before); // reading writes nothing
        const leaks = [...cloud.rawFiles(folder.id)].filter(([, f]) => EMAIL.test(new TextDecoder().decode(f.data)));
        expect(leaks.map(([p]) => p)).toEqual([]);
      });
  it("upgraded lists keep their v2 manifest and content behind one archive", () => {
    for (const name of ["upgraded-ts", "upgraded-py"]) {
      const root = join(VEC, "lists", name);
      expect(JSON.parse(readFileSync(join(root, "list.json"), "utf8")).v).toBe(2);
      const archives = readdirSync(join(root, "archive"), { recursive: true }).filter((p) => String(p).endsWith(".json"));
      expect(archives).toHaveLength(1);
      for (const f of readdirSync(join(root, "members"))) expect(JSON.parse(readFileSync(join(root, "members", f), "utf8")).v).toBe(2);
    }
  });
});
