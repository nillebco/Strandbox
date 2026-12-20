/**
 * Format v2 hardening (docs/proposals/0001): owner role, removal with and without rotation, ownership transfer,
 * leave, concurrent rotations, truncation / divergence detection and repair. TypeScript clients on storage-memory.
 */
import {
  buildMembershipEntry,
  hashLine,
  initialCursor,
  ListEngine,
  MemoryStore,
  StorageAccessError,
  StorageExistsError,
} from "@strandbox/core";
import { canonicalize, generateDevice, utf8 } from "@strandbox/crypto";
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

describe("owner role", () => {
  it("the owner removes without rotation: no longer listed, unshared, cannot read or write; no key changes", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B, C] = engines as [ListEngine, ListEngine, ListEngine];
    const epoch = A.epoch;
    await add(C, "from carol");
    await A.sync();
    const keyFiles = [...cloud.rawFiles(folder).keys()].filter((f) => f.startsWith("keys/")).sort();

    expect(await A.remove(id(carol))).toBeNull();
    const r = await A.sync();
    expect(r.owner).toBe(id(alice));
    expect(r.active).toEqual([id(alice), id(bob)].sort());
    expect(r.epoch).toBe(epoch); // same epoch, same key
    expect([...cloud.rawFiles(folder).keys()].filter((f) => f.startsWith("keys/")).sort()).toEqual(keyFiles);
    expect((await alice.adapter.listAccess(A.folder)).map((a) => a.accountId).sort()).toEqual(["acct-alice", "acct-bob"]);
    await expect(C.sync()).rejects.toBeInstanceOf(StorageAccessError);
    await expect(carol.adapter.write(A.folder, logPath(carol), utf8("x"), { createOnly: true })).rejects.toBeInstanceOf(StorageAccessError);
    expect((await B.sync()).active).toEqual(r.active);
    expect(titles(B)).toEqual(["from carol"]); // what she wrote stays
    expect((await A.sync()).pending).toEqual([]); // not offered for re-admission
  });

  it("known limit: after a removal without rotation the removed member can still decrypt if it regains access; after remove-and-rotate it cannot", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol", "dave"]);
    const [alice, , carol, dave] = actors as [Actor, Actor, Actor, Actor];
    const [A, B, C, D] = engines as [ListEngine, ListEngine, ListEngine, ListEngine];
    const genesis = A.epoch as string;

    // --- Carol: removed without rotation
    await A.remove(id(carol));
    await add(A, "written after carol's removal");
    await alice.adapter.share(A.folder, "carol@example.com"); // e.g. re-shared by mistake, or the folder moved under a shared parent
    await C.sync();
    expect(titles(C)).toContain("written after carol's removal"); // she still holds the key
    await expect(add(C, "x")).rejects.toThrow(/not an active member/); // an honest client stops writing...
    await (await forge(cloud, folder, carol, A.listId)).op(genesis, "forged by carol after her removal");
    expect((await A.sync()).issues).toEqual([]);
    expect(titles(A)).toContain("forged by carol after her removal"); // ...but nothing rejects her lines: there is no cutoff
    expect(((await A.checkAccess()) ?? []).map((a) => a.accountId)).toEqual(["acct-carol"]); // what the client can do: warn

    // --- Dave: removed with rotation
    await add(D, "from dave, read by the owner");
    await A.sync();
    await add(D, "from dave, not read by the owner");
    await B.sync();
    expect(titles(B)).toContain("from dave, not read by the owner");
    const epoch = (await A.remove(id(dave), { rotate: true })) as string;
    expect(epoch).not.toBe(genesis);
    await add(A, "written after the rotation");
    await alice.adapter.share(A.folder, "dave@example.com");
    await D.sync();
    expect(D.hasKey(epoch)).toBe(false);
    expect(titles(D)).not.toContain("written after the rotation");
    expect(
      [...cloud.rawFiles(folder).keys()]
        .filter((f) => f.startsWith(`keys/${epoch}/`))
        .map((f) => f.split("/")[3])
        .sort(),
    ).toEqual([`${id(alice)}.age`, `${id(actors[1] as Actor)}.age`].sort());
    // the rotation cuts every gone member at what the owner had read: Dave's unread line and anything forged later
    await (await forge(cloud, folder, dave, A.listId)).op(genesis, "forged by dave after the rotation");
    await (await forge(cloud, folder, carol, A.listId)).op(genesis, "forged by carol after the rotation");
    for (const e of [A, B]) {
      const r = await e.sync();
      expect(r.issues.map((i) => [i.path, i.reason]).sort()).toEqual(
        [
          [logPath(carol), "beyond rotation cutoff"],
          [logPath(dave), "beyond rotation cutoff"],
        ].sort(),
      );
      expect(titles(e)).toContain("from dave, read by the owner");
      expect(titles(e)).toContain("forged by carol after her removal"); // accepted before the rotation: stays
      for (const t of ["from dave, not read by the owner", "forged by dave after the rotation", "forged by carol after the rotation"])
        expect(titles(e)).not.toContain(t);
    }
    expect(canonicalize(A.state())).toBe(canonicalize(B.state()));
  });

  it("a remove or rotate signed by a non-owner is refused by the client, and ignored and reported by everyone if forged", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B, C] = engines as [ListEngine, ListEngine, ListEngine];
    await expect(B.remove(id(carol))).rejects.toThrow(/only the owner/);
    await expect(B.rotate()).rejects.toThrow(/only the owner/);
    await expect(B.transfer(id(carol))).rejects.toThrow(/only the owner/);
    // a modified client writes them anyway
    const mpath = `membership/${bob.me.device.deviceId}.jsonl`;
    const base = { ts: "2027-01-01T00:00:00Z", epoch: A.epoch as string };
    const e1 = canonicalize(
      buildMembershipEntry(
        bob.me.identity,
        { seq: 1, prev: initialCursor("membership", A.listId, bob.me.device.deviceId).prev, ...base },
        { op: "remove", gen: 0, member: id(carol), seen: {} },
      ),
    );
    const e2 = canonicalize(
      buildMembershipEntry(bob.me.identity, { seq: 2, prev: hashLine(e1), ...base }, { op: "rotate", gen: 0, cutoff: {} }),
    );
    cloud.tamper(folder, mpath, utf8(`${e1}\n${e2}\n`), { accountId: "acct-bob" });
    for (const e of [A, C]) {
      const r = await e.sync();
      expect(r.issues).toEqual([
        { path: mpath, line: 1, reason: "not signed by the owner" },
        { path: mpath, line: 2, reason: "not signed by the owner" },
      ]);
      expect(r.active).toEqual([id(alice), id(bob), id(carol)].sort());
      expect(r.heads).toEqual([A.epoch]);
    }
  });

  it("ownership transfer: the new owner removes, the old owner's later owner-only entries are ignored", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B, C] = engines as [ListEngine, ListEngine, ListEngine];
    await expect(A.transfer(id(alice))).rejects.toThrow(/another current member/);
    await A.transfer(id(bob));
    for (const e of [A, B, C]) expect((await e.sync()).owner).toBe(id(bob));
    await expect(A.remove(id(carol))).rejects.toThrow(/only the owner/);
    // the old owner forges a removal as if it were still generation 0
    const mpath = `membership/${alice.me.device.deviceId}.jsonl`;
    const text0 = text(cloud, folder, mpath);
    const lines = text0.trimEnd().split("\n");
    const last = JSON.parse(lines.at(-1) as string);
    const forged = canonicalize(
      buildMembershipEntry(
        alice.me.identity,
        { seq: last.seq + 1, prev: hashLine(lines.at(-1) as string), ts: "2027-01-01T00:00:00Z", epoch: A.epoch as string },
        { op: "remove", gen: 0, member: id(carol), seen: {} },
      ),
    );
    cloud.tamper(folder, mpath, utf8(`${text0}${forged}\n`), { accountId: "acct-alice" });
    const rb = await B.sync();
    expect(rb.issues).toEqual([{ path: mpath, line: lines.length + 1, reason: "not signed by the owner" }]);
    expect(rb.active).toHaveLength(3);
    // the new owner removes Carol, then the former owner; the former owner could also simply leave
    await B.remove(id(carol));
    await B.remove(id(alice), { rotate: true });
    const r = await B.sync();
    expect(r.active).toEqual([id(bob)]);
    expect(r.owner).toBe(id(bob));
  });

  it("leave: a member leaves, its later entries do not count; the owner cannot leave without transferring", async () => {
    const { actors, engines } = await setup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B, C] = engines as [ListEngine, ListEngine, ListEngine];
    await expect(A.leave()).rejects.toThrow(/owner cannot leave/);
    await B.leave();
    for (const e of [A, C]) expect((await e.sync()).active).toEqual([id(alice), id(carol)].sort());
    await expect(add(B, "x")).rejects.toThrow(/not an active member/);
    await expect(B.invite("carol@example.com")).rejects.toThrow(/not an active member/);
    // after transferring, the former owner can leave
    await A.transfer(id(carol));
    await A.leave();
    const r = await C.sync();
    expect([r.owner, r.active]).toEqual([id(carol), [id(carol)]]);
    expect(r.issues).toEqual([]);
    void bob;
  });

  it("two devices of the owner rotate concurrently: one epoch, one key, the removed member excluded", async () => {
    const { cloud, actors, engines, folder } = await setup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = actors as [Actor, Actor, Actor];
    const [A, B] = engines as [ListEngine, ListEngine];
    const A2 = await ListEngine.open(alice.adapter, A.folder, { identity: alice.me.identity, device: generateDevice() }, TASKS_APP);
    await A.sync();
    await add(A, "before");
    await A2.sync();

    const e1 = (await A.remove(id(carol), { rotate: true })) as string; // device 1 removes and rotates
    const e2 = await A2.rotate(); // device 2 rotates without having seen the removal: its key is wrapped for Carol too
    expect(e1).not.toBe(e2);
    expect([...cloud.rawFiles(folder).keys()].some((f) => f.startsWith(`keys/${e2}/`) && f.endsWith(`/${id(carol)}.age`))).toBe(true);
    const [r1, r2] = [await A.sync(), await A2.sync()];
    expect(r1.heads).toEqual([e1, e2].sort());
    expect(r2.heads).toEqual(r1.heads);
    expect(r1.epoch).toBeNull();

    // both devices merge before seeing each other's merge; Bob arrives afterwards and has nothing to add
    await A.maintain();
    await A2.maintain();
    await B.sync();
    await B.maintain();
    const reports = [await A.sync(), await A2.sync(), await B.sync()];
    const epoch = reports[0]?.epoch as string;
    expect(epoch).not.toBeNull();
    for (const r of reports) {
      expect([r.epoch, r.heads, r.issues]).toEqual([epoch, [epoch], []]);
      expect(r.active).toEqual([id(alice), id(bob)].sort());
    }
    // two candidate keys (one per merging device), none wrapped for Carol; every writer converges on the lowest key id
    const keyFiles = [...cloud.rawFiles(folder).keys()].filter((f) => f.startsWith(`keys/${epoch}/`));
    const kids = [...new Set(keyFiles.map((f) => f.split("/")[2] as string))].sort();
    expect(kids).toHaveLength(2);
    expect(keyFiles.some((f) => f.endsWith(`/${id(carol)}.age`))).toBe(false);
    await add(A, "from device 1");
    await add(A2, "from device 2");
    await add(B, "from bob");
    for (const p of [logPath(alice), `log/${A2.me.device.deviceId}.jsonl`, logPath(bob)])
      expect(JSON.parse(text(cloud, folder, p).trimEnd().split("\n").at(-1) as string)).toMatchObject({ epoch, kid: kids[0] });
    for (const e of [A, A2, B]) await e.sync();
    expect(titles(A)).toEqual(["before", "from bob", "from device 1", "from device 2"]);
    expect(canonicalize(A2.state())).toBe(canonicalize(A.state()));
    expect(canonicalize(B.state())).toBe(canonicalize(A.state()));
    // nothing more to merge, and create-only refuses to overwrite a key file
    const before = [...cloud.rawFiles(folder).keys()].sort();
    for (const e of [A, A2, B]) await e.maintain();
    expect([...cloud.rawFiles(folder).keys()].sort()).toEqual(before);
    await expect(alice.adapter.write(A.folder, keyFiles[0] as string, utf8("x"), { createOnly: true })).rejects.toBeInstanceOf(
      StorageExistsError,
    );
  });

  it("lines written at an old epoch by a member that has not seen the rotation are accepted", async () => {
    const { engines } = await setup(["alice", "bob"]);
    const [A, B] = engines as [ListEngine, ListEngine];
    const epoch = await A.rotate();
    await add(B, "bob, old epoch"); // Bob has not synced
    expect((await A.sync()).issues).toEqual([]);
    expect(titles(A)).toEqual(["bob, old epoch"]);
    await B.sync();
    await add(B, "bob, new epoch");
    expect(B.epoch).toBe(epoch);
    await A.sync();
    expect(titles(A)).toEqual(["bob, new epoch", "bob, old epoch"]);
  });
});

describe("truncated, diverged or deleted logs", () => {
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
