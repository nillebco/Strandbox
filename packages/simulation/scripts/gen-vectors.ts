/**
 * Generates the format v3 test vectors written by TypeScript:
 *   test-vectors/v3/primitives.json, test-vectors/v3/lists/{ts-written,tampered,kv-ts-written,upgraded-ts}/
 * Usage: pnpm --filter @strandbox/simulation gen:vectors   (re-run only when the format changes)
 * The v1 and v2 vectors (test-vectors/v1/, test-vectors/v2/) are frozen and never regenerated.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AppSpec,
  buildCheckpointLine,
  buildManifest,
  buildMemberDoc,
  buildMembershipEntry,
  buildOpLine,
  deviceEntry,
  digestAccount,
  genesisPrev,
  hashLine,
  ListEngine,
  type MembershipOp,
} from "@strandbox/core";
import {
  archiveId,
  b64,
  canonicalize,
  deviceFromSeed,
  emailDigest,
  generateDevice,
  generateIdentity,
  genesisEpochId,
  h2,
  hex,
  identityFromSecrets,
  keyId,
  mergeEpochId,
  rotateEpochId,
  sealArchive,
  utf8,
  wrapEpochKey,
} from "@strandbox/crypto";
import { MemoryCloud } from "@strandbox/storage-memory";
import { createTask, deleteTask, setDone, TASKS_APP } from "@strandbox/tasks";
import * as age from "age-encryption";
import { forge } from "../src/forge.js";
import { exportToDir, readDirSnapshot } from "../src/fsbridge.js";
import type { Actor } from "../src/helpers.js";
import { KV_APP, kvAppend, kvPut, kvRemove } from "../src/kv.js";

const ROOT = join(import.meta.dirname, "..", "..", "..", "test-vectors", "v3");
const seed = (n: number) => new Uint8Array(32).fill(n);
const json = (o: unknown) => `${JSON.stringify(o, null, 1)}\n`;
const TS = "2026-12-20T10:00:00Z";

async function primitives() {
  const ageIdentity = await age.generateX25519Identity();
  const ed = seed(0x11);
  const id = await identityFromSecrets(ageIdentity, ed);
  const dev = deviceFromSeed(seed(0x22));
  const listId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const key = seed(0x33);
  const genesis = genesisEpochId(listId);

  const op = {
    list_id: listId,
    device_seed_hex: hex(dev.seed),
    epoch: genesis,
    seq: 1,
    prev: genesisPrev("log", listId, dev.deviceId),
    ts: TS,
    key_hex: hex(key),
    nonce_hex: hex(new Uint8Array(24).fill(0x40)),
    payload_b64: b64(utf8("payload-1")),
  };
  const opRaw = buildOpLine({
    listId,
    device: dev,
    epoch: genesis,
    seq: 1,
    prev: op.prev,
    ts: TS,
    key,
    payload: utf8("payload-1"),
    nonce: new Uint8Array(24).fill(0x40),
  });
  const heads = {
    log: { [dev.deviceId]: [1, hashLine(opRaw)] as [number, string] },
    membership: { d_aaaaaaaaaaaaaaaa: [3, "ab".repeat(32)] as [number, string] },
  };
  const cpRaw = buildCheckpointLine({ device: dev, seq: 2, prev: hashLine(opRaw), ts: TS, heads });

  const other = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const seen = { d_bbbbbbbbbbbbbbbb: [2, "cd".repeat(32)] as [number, string] };
  const ops: MembershipOp[] = [
    { op: "invite", provider: "memory", email_h: emailDigest(listId, "bob@example.com") },
    { op: "upgrade", gen: 0 },
    { op: "admit", member: other },
    { op: "remove", gen: 0, member: other, seen },
    { op: "rotate", gen: 0, cutoff: { [other]: { d_bbbbbbbbbbbbbbbb: [7, "ef".repeat(32)] }, cccccccccccccccccccccccc: {} } },
    { op: "transfer", gen: 0, member: "cccccccccccccccccccccccc", seen: {} },
    { op: "leave", seen },
  ];
  const membership: unknown[] = [];
  let prev = genesisPrev("membership", listId, dev.deviceId);
  let rotateEpoch = "";
  for (const [i, op] of ops.entries()) {
    const raw = canonicalize(buildMembershipEntry(id, { seq: i + 1, prev, ts: TS, epoch: genesis }, op));
    membership.push({ seq: i + 1, prev, ts: TS, epoch: genesis, op, raw });
    prev = hashLine(raw);
    if (op.op === "rotate") rotateEpoch = rotateEpochId(listId, genesis, prev);
  }
  const sibling = rotateEpochId(listId, genesis, "12".repeat(32));
  const parents = [rotateEpoch, sibling].sort();
  const mergeOp: MembershipOp = { op: "merge", parents };
  const mergeRaw = canonicalize(
    buildMembershipEntry(id, { seq: ops.length + 1, prev, ts: TS, epoch: mergeEpochId(listId, parents) }, mergeOp),
  );
  membership.push({ seq: ops.length + 1, prev, ts: TS, epoch: mergeEpochId(listId, parents), op: mergeOp, raw: mergeRaw });

  const nameNonce = new Uint8Array(24).fill(0x50);
  const manifest = buildManifest(id, listId, TS, "Groceries ☕", key, { id: "tasks", schema: 1 }, nameNonce);
  const memberDoc = buildMemberDoc(
    id,
    [digestAccount(listId, { provider: "gdrive", account_id: "perm1234", email: "Alice@Example.com" })],
    [deviceEntry(dev, TS)],
  );
  const archivePlain = utf8(
    canonicalize({ members: { [id.memberId]: `${canonicalize(memberDoc)}\n` }, membership: { [dev.deviceId]: `${mergeRaw}\n` }, v: 3 }),
  );
  const archiveNonce = new Uint8Array(24).fill(0x60);
  const archiveRaw = canonicalize(sealArchive(key, { listId, epoch: genesis, kid: keyId(key) }, archivePlain, archiveNonce));
  const wrapped = await wrapEpochKey(id, { memberId: id.memberId, ageRecipient: id.ageRecipient }, listId, genesis, key);

  return {
    version: 3,
    note: "Vectors generated by packages/simulation/scripts/gen-vectors.ts — TEST keys only, never reuse.",
    identity: {
      ed_seed_hex: hex(ed),
      age_identity: ageIdentity,
      member_id: id.memberId,
      device_seed_hex: hex(dev.seed),
      device_id: dev.deviceId,
    },
    list_id: listId,
    h2: [{ tag: "epoch", obj: { kind: "genesis", list_id: listId }, hex: hex(h2("epoch", { kind: "genesis", list_id: listId })) }],
    key_id: [{ key_hex: hex(key), key_id: keyId(key) }],
    epoch_ids: {
      genesis,
      rotate: { parent: genesis, entry: "12".repeat(32), id: sibling },
      merge: { parents, id: mergeEpochId(listId, parents) },
    },
    genesis_prev: {
      device_id: dev.deviceId,
      log: genesisPrev("log", listId, dev.deviceId),
      membership: genesisPrev("membership", listId, dev.deviceId),
    },
    op_line: { ...op, raw: opRaw },
    checkpoint_line: { seq: 2, prev: hashLine(opRaw), ts: TS, heads, raw: cpRaw },
    membership_entry: membership,
    rotate_epoch: rotateEpoch,
    manifest: {
      created: TS,
      name: "Groceries ☕",
      key_hex: hex(key),
      nonce_hex: hex(nameNonce),
      app: { id: "tasks", schema: 1 },
      raw: canonicalize(manifest),
    },
    key_envelope: { epoch: genesis, kid: keyId(key), key_hex: hex(key), age_b64: b64(wrapped) },
    email_digest: ["alice@example.com", "  Alice@EXAMPLE.com\t", "élodie@example.com", "ÉLODIE@example.com"].map((email) => ({
      list_id: listId,
      email,
      digest: emailDigest(listId, email),
    })),
    member_doc: { list_id: listId, created: TS, raw: canonicalize(memberDoc) },
    archive: {
      epoch: genesis,
      kid: keyId(key),
      key_hex: hex(key),
      nonce_hex: hex(archiveNonce),
      plain: new TextDecoder().decode(archivePlain),
      raw: archiveRaw,
      archive_id: archiveId(utf8(archiveRaw)),
    },
  };
}

let clock = Date.parse("2026-12-20T09:00:00Z");
const now = () => {
  clock += 1000;
  return new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z");
};

async function people(cloud: MemoryCloud, names: string[]): Promise<Actor[]> {
  return Promise.all(
    names.map(async (name) => {
      const acct = { accountId: `acct-${name}`, email: `${name}@example.com` };
      return { name, adapter: cloud.addAccount(acct), me: { identity: await generateIdentity(), device: generateDevice() } };
    }),
  );
}

const expectedOf = (engine: ListEngine, report: Awaited<ReturnType<ListEngine["sync"]>>) => ({
  epoch: report.epoch,
  heads: report.heads,
  owner: report.owner,
  active: report.active,
  issues: report.issues,
  format: report.format,
  state: engine.state(),
});

function writeList(
  cloud: MemoryCloud,
  name: string,
  engine: ListEngine,
  report: Awaited<ReturnType<ListEngine["sync"]>>,
  actors: Actor[],
  app: AppSpec,
  readers: string[],
) {
  const dir = join(ROOT, "lists", name);
  exportToDir(
    cloud,
    engine.folder.id,
    dir,
    actors.map((a) => a.adapter.acct),
  );
  writeFileSync(join(ROOT, "lists", `${name}.expected.json`), json(expectedOf(engine, report)));
  writeFileSync(
    join(ROOT, "lists", `${name}.secrets.json`),
    json({
      warning: "TEST KEYS ONLY — never reuse",
      provider: "memory",
      app: { id: app.id, schema: app.schema },
      list_id: engine.listId,
      readers,
      members: Object.fromEntries(
        actors.map((p) => [
          p.name,
          {
            member_id: p.me.identity.memberId,
            age_identity: p.me.identity.ageIdentity,
            ed25519_seed: b64(p.me.identity.edSeed),
            device_seed: b64(p.me.device.seed),
            ...p.adapter.acct,
          },
        ]),
      ),
    }),
  );
  return dir;
}

/** A `tasks` list exercising everything v2 adds: owner role, removal with and without rotation, leave, transfer, merge. */
async function tasksList() {
  const cloud = new MemoryCloud();
  const actors = await people(cloud, ["alice", "bob", "carol", "dave"]);
  const [alice, bob, carol, dave] = actors as [Actor, Actor, Actor, Actor];
  const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Groceries ☕", { now });
  const genesis = A.epoch as string;
  const engines = [A];
  for (const o of [bob, carol, dave]) {
    await A.invite(o.adapter.acct.email);
    engines.push(await ListEngine.open(o.adapter, A.folder, o.me, TASKS_APP, { now }));
    await A.sync();
    await A.admitPending();
  }
  const [, B, C, D] = engines as [ListEngine, ListEngine, ListEngine, ListEngine];
  for (const e of engines) await e.sync();
  await A.transact(
    (d) => void createTask(d, { title: "Milk", labels: ["groceries"], notes: "semi-skimmed" }, "01KCV0000000000000000MILK0"),
  );
  await C.transact((d) => void createTask(d, { title: "Bread 🥖", priority: 2, due: "2026-12-24" }, "01KCV000000000000000BREAD0"));
  await D.transact((d) => void createTask(d, { title: "Coffee" }, "01KCV0000000000000000COFFE"));
  for (const e of engines) await e.sync();
  await B.transact((d) => setDone(d, "01KCV0000000000000000MILK0"));
  await A.sync();
  // the owner removes Carol without rotation: a line she writes afterwards is still accepted
  await A.remove(carol.me.identity.memberId);
  await (await forge(cloud, A.folder.id, carol, A.listId, now())).op(genesis, "from carol, after her removal (no rotation)");
  // Dave leaves; Bob (not the owner) forges a removal of the owner
  await D.sync();
  await D.leave();
  const bobFile = `membership/${bob.me.device.deviceId}.jsonl`;
  const forged = buildMembershipEntry(
    bob.me.identity,
    { seq: 1, prev: genesisPrev("membership", A.listId, bob.me.device.deviceId), ts: now(), epoch: genesis },
    { op: "remove", gen: 0, member: alice.me.identity.memberId, seen: {} },
  );
  cloud.tamper(A.folder.id, bobFile, utf8(`${canonicalize(forged)}\n`), { accountId: "acct-bob" });
  // two devices of the owner rotate concurrently, then both merge
  const A2 = await ListEngine.open(alice.adapter, A.folder, { identity: alice.me.identity, device: generateDevice() }, TASKS_APP, { now });
  await A.sync();
  await A.rotate();
  await A2.rotate();
  await A.sync();
  await A2.sync();
  await A.maintain();
  await A2.maintain();
  await A.sync();
  await B.sync();
  await A.transact((d) => deleteTask(d, "01KCV000000000000000BREAD0"));
  await B.transact(
    (d) => void createTask(d, { title: "After the merge", parent: "01KCV0000000000000000MILK0" }, "01KCV0000000000000000AFTER"),
  );
  await A.checkpoint();
  // after the rotation Carol's lines are cut at what the owner had read
  await (await forge(cloud, A.folder.id, carol, A.listId, now())).op(genesis, "from carol, after the rotation");
  // ownership goes to Bob
  await A.sync();
  await A.transfer(bob.me.identity.memberId);
  await B.sync();
  await B.transact((d) => void createTask(d, { title: "From the new owner" }, "01KCV0000000000000000OWNER"));
  const report = await A.sync();
  await B.sync();
  if (canonicalize(A.state()) !== canonicalize(B.state())) throw new Error("A and B diverge");
  if (report.issues.length !== 2 || report.epoch === null || report.owner !== bob.me.identity.memberId)
    throw new Error("unexpected report");
  const dir = writeList(cloud, "ts-written", A, report, actors, TASKS_APP, ["alice", "bob"]);

  // tampered variant: the 2nd line of Bob's log is altered (ts changed, signature kept)
  const tdir = join(ROOT, "lists", "tampered");
  rmSync(tdir, { recursive: true, force: true });
  cpSync(dir, tdir, { recursive: true });
  const logFile = join(tdir, "log", `${bob.me.device.deviceId}.jsonl`);
  const lines = readFileSync(logFile, "utf8").trimEnd().split("\n");
  const o = JSON.parse(lines[1] as string);
  o.ts = "2030-01-01T00:00:00Z";
  lines[1] = canonicalize(o);
  writeFileSync(logFile, `${lines.join("\n")}\n`);
  const cloud2 = new MemoryCloud();
  const a2 = cloud2.addAccount(alice.adapter.acct);
  const fresh = await ListEngine.open(a2, cloud2.loadFolder("t", readDirSnapshot(tdir)), alice.me, TASKS_APP);
  const rep = await fresh.sync();
  writeFileSync(join(ROOT, "lists", "tampered.expected.json"), json(expectedOf(fresh, rep)));
  cpSync(join(ROOT, "lists", "ts-written.secrets.json"), join(ROOT, "lists", "tampered.secrets.json"));
}

/** List of the second domain (kvnotes), written by TypeScript. */
async function kvList() {
  const cloud = new MemoryCloud();
  const actors = await people(cloud, ["alice", "bob"]);
  const [alice, bob] = actors as [Actor, Actor];
  const A = await ListEngine.create(alice.adapter, alice.me, KV_APP, "Notebook", { now });
  await A.transact((d) => kvPut(d, "wifi", "guests ☕"));
  await A.transact((d) => kvAppend(d, "created by alice (TS)"));
  await A.invite("bob@example.com");
  const B = await ListEngine.open(bob.adapter, A.folder, bob.me, KV_APP, { now });
  await A.sync();
  await A.admitPending();
  await B.sync();
  await B.transact((d) => kvPut(d, "gate-code", "ask ☎"));
  await B.transact((d) => kvAppend(d, "bob was here"));
  await A.transact((d) => kvPut(d, "temp", "x"));
  await A.sync();
  await A.transact((d) => kvRemove(d, "temp"));
  await B.sync();
  const report = await A.sync();
  if (canonicalize(A.state()) !== canonicalize(B.state())) throw new Error("kv: A and B diverge");
  writeList(cloud, "kv-ts-written", A, report, actors, KV_APP, ["alice", "bob"]);
}

/** A list created in v2 (two members, a pending invitation) and upgraded in place by its owner (FORMAT.md § 8.7). */
async function upgradedList() {
  const cloud = new MemoryCloud();
  const actors = await people(cloud, ["alice", "bob", "carol"]);
  const [alice, bob, carol] = actors as [Actor, Actor, Actor];
  const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Shared since v2", { now, createVersion: 2 });
  await A.invite("bob@example.com");
  const B = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP, { now });
  await A.sync();
  await A.admitPending();
  await B.sync();
  await A.transact((d) => void createTask(d, { title: "Written in v2 by alice" }, "01KCV00000000000000000V2A0"));
  await B.transact((d) => void createTask(d, { title: "Written in v2 by bob" }, "01KCV00000000000000000V2B0"));
  await A.invite("carol@example.com");
  await ListEngine.open(carol.adapter, A.folder, carol.me, TASKS_APP, { now });
  await A.sync();
  await B.sync();
  const A2 = await ListEngine.open(alice.adapter, A.folder, alice.me, TASKS_APP, { now, autoUpgrade: true });
  const B2 = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP, { now });
  await B2.transact((d) => void createTask(d, { title: "Written in v3 by bob" }, "01KCV00000000000000000V3B0"));
  await B2.invite("carol@example.com");
  const report = await A2.sync();
  await B2.sync();
  if (canonicalize(A2.state()) !== canonicalize(B2.state())) throw new Error("upgraded: A and B diverge");
  if (report.format !== 3 || report.issues.length) throw new Error("upgraded: unexpected report");
  writeList(cloud, "upgraded-ts", A2, report, actors, TASKS_APP, ["alice", "bob"]);
}

mkdirSync(join(ROOT, "lists"), { recursive: true });
writeFileSync(join(ROOT, "primitives.json"), json(await primitives()));
await tasksList();
await kvList();
await upgradedList();
console.log("vectors written to", ROOT);
