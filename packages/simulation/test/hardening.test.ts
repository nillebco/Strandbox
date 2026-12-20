/**
 * Format v2 hardening (docs/proposals/0001): concurrent removals, removal cutoff, old-epoch lines,
 * truncation / divergence detection and repair. TypeScript clients on storage-memory.
 */
import { buildMembershipEntry, hashLine, initialCursor, ListEngine, MemoryStore, StorageExistsError } from "@strandbox/core";
import { canonicalize, generateDevice, generateIdentity, utf8 } from "@strandbox/crypto";
import { canonicalState, createTask, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { forge } from "../src/forge.js";
import { type Actor, actor, MemoryCloud } from "../src/helpers.js";

const titles = (e: ListEngine) =>
  Object.values(canonicalState(e.doc).tasks)
    .map((t) => t.title as string)
    .sort();
const add = (e: ListEngine, title: string) => e.transact((d) => void createTask(d, { title }));
const text = (cloud: MemoryCloud, folder: string, path: string) => new TextDecoder().decode(cloud.rawFiles(folder).get(path)?.data);
const id = (a: Actor) => a.me.identity.memberId;
const logPath = (a: Actor) => `log/${a.me.device.deviceId}.jsonl`;

/** Alice creates a list and admits everyone else. */
async function setup(names: string[]) {
  const cloud = new MemoryCloud();
  const actors = await Promise.all(names.map((n) => actor(cloud, n)));
  const [alice, ...others] = actors as [Actor, ...Actor[]];
  const engines = [await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "List")];
  const A = engines[0] as ListEngine;
  for (const o of others) {
    await A.invite(o.adapter.acct.email);
    engines.push(await ListEngine.open(o.adapter, A.folder, o.me, TASKS_APP));
    await A.sync();
    await A.admitPending();
  }
  for (const e of engines) await e.sync();
  return { cloud, actors, engines, folder: A.folder.id };
}

describe("issue 1 — concurrent removals", () => {
  it("two members remove concurrently, both merge concurrently: one epoch, one member set, no key file written twice", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol", "dave"]);
    const [alice, bob, carol, dave] = actors as [Actor, Actor, Actor, Actor];
    const [A, B] = engines as [ListEngine, ListEngine];
    await add(A, "before");
    await B.sync();

    const eA = await A.remove(id(carol)); // Bob has not seen it
    const eB = await B.remove(id(dave)); // Alice has not seen it
    expect(eA).not.toBe(eB);
    const [ra, rb] = [await A.sync(), await B.sync()];
    expect(ra.heads).toEqual([eA, eB].sort());
    expect(rb.heads).toEqual(ra.heads);
    expect(ra.epoch).toBeNull();

    // both see the siblings and merge before either sees the other's merge
    await A.maintain();
    await B.maintain();
    const [sa, sb] = [await A.sync(), await B.sync()];
    expect(sa.epoch).not.toBeNull();
    expect(sb.epoch).toBe(sa.epoch);
    expect(sa.heads).toEqual([sa.epoch]);
    expect(sa.active).toEqual([id(alice), id(bob)].sort());
    expect(sb.active).toEqual(sa.active);
    expect(sa.issues).toEqual([]);

    // two candidate keys for the merge epoch, each wrapped for both members; writers converge on the lowest key id
    const keyFiles = [...cloud.rawFiles(folder).keys()].filter((f) => f.startsWith(`keys/${sa.epoch}/`));
    const kids = [...new Set(keyFiles.map((f) => f.split("/")[2] as string))].sort();
    expect(kids).toHaveLength(2);
    expect(keyFiles).toHaveLength(4);
    await add(A, "from alice");
    await add(B, "from bob");
    for (const who of [alice, bob])
      expect(JSON.parse(text(cloud, folder, logPath(who)).trimEnd().split("\n").at(-1) as string)).toMatchObject({
        epoch: sa.epoch,
        kid: kids[0],
      });
    await A.sync();
    await B.sync();
    expect(titles(A)).toEqual(["before", "from alice", "from bob"]);
    expect(canonicalize(A.state())).toBe(canonicalize(B.state()));
    expect(A.state().settings).toMatchObject({ epoch: sa.epoch });

    // nothing more to merge, and create-only refuses to overwrite a key file
    const before = [...cloud.rawFiles(folder).keys()].sort();
    await A.maintain();
    await B.maintain();
    expect([...cloud.rawFiles(folder).keys()].sort()).toEqual(before);
    await expect(alice.adapter.write(A.folder, keyFiles[0] as string, utf8("x"), { createOnly: true })).rejects.toBeInstanceOf(
      StorageExistsError,
    );
    // neither removed member got a key of the other branch's successor
    for (const gone of [carol, dave]) expect(keyFiles.some((f) => f.endsWith(`/${id(gone)}.age`))).toBe(false);
  });

  it("a third member can merge for the two removers, and a late reader computes the same result", async () => {
    const { actors, engines } = await setup(["alice", "bob", "carol", "dave", "erin"]);
    const [alice, bob, , , erin] = actors as Actor[] as [Actor, Actor, Actor, Actor, Actor];
    const [A, B, , , E] = engines as ListEngine[] as [ListEngine, ListEngine, ListEngine, ListEngine, ListEngine];
    await A.remove(id(actors[2] as Actor));
    await B.remove(id(actors[3] as Actor));
    await E.sync();
    expect((await E.sync()).epoch).toBeNull();
    await add(E, "erin merges first"); // any write merges first
    const [ra, rb, re] = [await A.sync(), await B.sync(), await E.sync()];
    expect(re.epoch).not.toBeNull();
    expect([ra.epoch, rb.epoch]).toEqual([re.epoch, re.epoch]);
    expect(re.active).toEqual([id(alice), id(bob), id(erin)].sort());
    await add(A, "alice after");
    await E.sync();
    expect(titles(E)).toEqual(["alice after", "erin merges first"]);
    const A2 = await ListEngine.open(alice.adapter, A.folder, { identity: alice.me.identity, device: generateDevice() }, TASKS_APP);
    expect((await A2.sync()).epoch).toBe(re.epoch);
    expect(canonicalize(A2.state())).toBe(canonicalize(E.state()));
  });
});

describe("issue 2 — writes after removal", () => {
  it("a removed member's lines beyond the cutoff are rejected by everyone, whatever epoch they claim; late membership entries have no effect", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B, C] = engines as [ListEngine, ListEngine, ListEngine];
    const genesis = A.epoch as string;
    await add(C, "carol 1");
    await A.sync();
    await add(C, "carol 2 (alice has not read it)");
    await B.sync();
    expect(titles(B)).toContain("carol 2 (alice has not read it)");
    const docBefore = B.doc;

    const epoch = await A.remove(id(carol));
    // Bob had accepted a line beyond the cutoff: it is rolled back, and both converge
    const rb = await B.sync();
    expect(rb.issues.map((i) => i.reason)).toEqual(["beyond removal cutoff"]);
    expect(rb.issues[0]?.path).toBe(logPath(carol));
    expect(titles(B)).toEqual(["carol 1"]);
    expect(B.doc).not.toBe(docBefore);
    expect(canonicalize(B.state())).toBe(canonicalize(A.state()));

    // Carol kept write access: she appends at the old epoch (whose key she has) and back-dates membership entries
    const f = await forge(cloud, folder, carol, A.listId);
    await f.op(genesis, "carol after removal, old epoch");
    const mpath = `membership/${carol.me.device.deviceId}.jsonl`;
    const puppet = await generateIdentity();
    const entries = [
      buildMembershipEntry(
        carol.me.identity,
        { seq: 1, prev: initialCursor("membership", A.listId, carol.me.device.deviceId).prev, ts: "2027-01-01T00:00:00Z", epoch: genesis },
        { op: "admit", member: puppet.memberId },
      ),
    ];
    entries.push(
      buildMembershipEntry(
        carol.me.identity,
        { seq: 2, prev: hashLine(canonicalize(entries[0])), ts: "2027-01-01T00:00:00Z", epoch: genesis },
        { op: "remove", member: id(bob), seen: {}, cutoff: {} },
      ),
    );
    cloud.tamper(folder, mpath, utf8(entries.map((e) => `${canonicalize(e)}\n`).join("")), { accountId: "acct-carol" });

    for (const e of [A, B]) {
      const r = await e.sync();
      expect(r.epoch).toBe(epoch);
      expect(r.active).toEqual([id(alice), id(bob)].sort());
      expect(r.issues).toEqual([{ path: logPath(carol), line: r.issues[0]?.line, reason: "beyond removal cutoff" }]);
      expect(titles(e)).toEqual(["carol 1"]);
    }
    // a new epoch after that still excludes the puppet, and Bob can still write
    await add(B, "bob still here");
    await A.sync();
    expect(titles(A)).toEqual(["bob still here", "carol 1"]);
    void C;
  });

  it("a remaining member's old-epoch line is accepted if written before it saw the removal, rejected once its checkpoint shows it had", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol"]);
    const [, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B] = engines as [ListEngine, ListEngine];
    const genesis = A.epoch as string;
    const epoch = await A.remove(id(carol));
    await add(B, "bob, before seeing the removal"); // Bob has not synced: written at the old epoch, after the removal exists
    expect((await A.sync()).issues).toEqual([]);
    expect(titles(A)).toEqual(["bob, before seeing the removal"]);

    // Bob syncs: an honest client checkpoints its new view, then writes at the new epoch
    await B.sync();
    await add(B, "bob, new epoch");
    const lines = text(cloud, folder, logPath(bob))
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.slice(-2).map((l) => [l.t, l.epoch])).toEqual([
      ["cp", undefined],
      ["op", epoch],
    ]);

    // a modified client that has acknowledged the removal (its checkpoint says so) writes at the old epoch anyway
    const f = await forge(cloud, folder, bob, A.listId);
    await f.op(genesis, "bob, old epoch after the checkpoint");
    const r = await A.sync();
    expect(r.issues).toEqual([{ path: logPath(bob), line: lines.length + 1, reason: "stale epoch" }]);
    expect(titles(A)).toEqual(["bob, before seeing the removal", "bob, new epoch"]);
    // only that line is rejected: the chain continues
    await B.sync();
    await add(B, "bob, new epoch again");
    await A.sync();
    expect(titles(A)).toContain("bob, new epoch again");
  });
});

describe("issue 3 — truncated, diverged or deleted logs", () => {
  it("detected by clients that had read the file and, through checkpoints, by new clients; repaired by the owner", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob"]);
    const [alice, bob] = actors as [Actor, Actor];
    const [A, B] = engines as [ListEngine, ListEngine];
    const bobLog = logPath(bob);
    for (const t of ["b1", "b2", "b3"]) await add(B, t);
    await A.sync();
    await A.checkpoint(); // Alice attests the heads she has seen
    const full = text(cloud, folder, bobLog);

    // --- truncation (someone with write access drops Bob's last two lines)
    cloud.tamper(folder, bobLog, utf8(`${full.trimEnd().split("\n").slice(0, -2).join("\n")}\n`), { accountId: "acct-alice" });
    let r = await A.sync();
    expect(r.issues).toEqual([{ path: bobLog, reason: "file truncated" }]);
    expect(titles(A)).toEqual(["b1", "b2", "b3"]); // keeps serving the lines it has
    // a new device has no local copy: Alice's checkpoint proves the truncation
    const fresh = () =>
      ListEngine.open(alice.adapter, A.folder, { identity: alice.me.identity, device: generateDevice() }, TASKS_APP, {
        store: new MemoryStore(),
      });
    const N = await fresh();
    expect((await N.sync()).issues).toEqual([{ path: bobLog, reason: "file truncated" }]);
    expect(titles(N)).toEqual(["b1"]);
    // the owner repairs its own file from its local copy
    r = await B.sync();
    expect(r.repaired).toEqual([bobLog]);
    expect(text(cloud, folder, bobLog)).toBe(full);
    expect((await B.sync()).repaired).toEqual([]);
    expect((await A.sync()).issues).toEqual([]);
    expect((await N.sync()).issues).toEqual([]);
    expect(titles(N)).toEqual(["b1", "b2", "b3"]);

    // --- divergence (the last line is replaced by another validly signed line)
    cloud.tamper(folder, bobLog, utf8(`${full.trimEnd().split("\n").slice(0, -1).join("\n")}\n`), { accountId: "acct-alice" });
    await (await forge(cloud, folder, bob, A.listId)).op(A.epoch as string, "forged b3");
    r = await A.sync();
    expect(r.issues).toEqual([{ path: bobLog, reason: "chain diverged" }]);
    expect(titles(A)).toEqual(["b1", "b2", "b3"]);
    expect((await (await fresh()).sync()).issues).toEqual([{ path: bobLog, reason: "chain diverged" }]);
    // another member may not "restore" over a diverged file
    await expect(A.restoreFile(bobLog)).rejects.toThrow(/restore refused/);
    expect((await B.sync()).repaired).toEqual([bobLog]);
    expect((await A.sync()).issues).toEqual([]);

    // --- deletion, with the owner gone: detected; an explicit, prefix-extending restore by another member is allowed
    cloud.deleteFile(folder, bobLog);
    r = await A.sync();
    expect(r.issues).toEqual([{ path: bobLog, reason: "file missing" }]);
    expect(r.repaired).toEqual([]); // never automatic for someone else's file
    expect(titles(A)).toEqual(["b1", "b2", "b3"]);
    await A.restoreFile(bobLog);
    expect(text(cloud, folder, bobLog)).toBe(full);
    expect((await A.sync()).issues).toEqual([]);
    await expect(A.restoreFile(bobLog)).rejects.toThrow(/restore refused/); // nothing to restore

    // --- a truncated membership log is detected too, and the member set does not move
    const mlog = `membership/${alice.me.device.deviceId}.jsonl`;
    const mfull = text(cloud, folder, mlog);
    cloud.tamper(folder, mlog, utf8(`${mfull.trimEnd().split("\n")[0]}\n`), { accountId: "acct-bob" });
    r = await B.sync();
    expect(r.issues).toEqual([{ path: mlog, reason: "file truncated" }]);
    expect(r.active).toEqual([id(alice), id(bob)].sort());
    expect((await A.sync()).repaired).toEqual([mlog]);
    expect((await B.sync()).issues).toEqual([]);
  });
});
