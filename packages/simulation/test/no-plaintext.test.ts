/** Format v3: no email address in clear in a list folder, for new lists and for upgraded v2 lists (proposal 0006). */
import { ListEngine, MemoryStore } from "@strandbox/core";
import { canonicalState, createTask, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { type Actor, actor, MemoryCloud } from "../src/helpers.js";

const titles = (e: ListEngine) =>
  Object.values(canonicalState(e.doc).tasks)
    .filter((t) => !t.deleted)
    .map((t) => t.title as string)
    .sort();
const add = (e: ListEngine, title: string) => e.transact((d) => void createTask(d, { title }));
const EMAIL = /[a-z0-9._-]+@example\.com/i;
/** Paths of the files of the folder that contain an email address in clear. */
const plaintext = (cloud: MemoryCloud, e: ListEngine) =>
  [...cloud.rawFiles(e.folder.id)].filter(([, f]) => EMAIL.test(new TextDecoder().decode(f.data))).map(([p]) => p);
const json = (cloud: MemoryCloud, e: ListEngine, path: string) =>
  JSON.parse(new TextDecoder().decode(cloud.rawFiles(e.folder.id).get(path)?.data)) as Record<string, unknown>;

describe("v3 lists hold no email in clear", () => {
  it("invite, admission, writes, removal with rotation: no file ever contains an address", async () => {
    const cloud = new MemoryCloud();
    const [alice, bob, carol] = (await Promise.all(["alice", "bob", "carol"].map((n) => actor(cloud, n)))) as [Actor, Actor, Actor, Actor];
    const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Groceries");
    await A.invite("Bob@Example.com"); // case does not matter
    const B = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP);
    await A.sync();
    expect(await A.admitPending()).toEqual([bob.me.identity.memberId]);
    await B.sync();
    await add(B, "Milk");
    await A.invite("carol@example.com");
    await ListEngine.open(carol.adapter, A.folder, carol.me, TASKS_APP);
    const r = await A.sync();
    expect(r.format).toBe(3);
    expect(r.pending.map((p) => [p.memberId, p.admissible])).toEqual([[carol.me.identity.memberId, true]]);
    await A.remove(bob.me.identity.memberId, { rotate: true });
    await A.sync();
    expect(titles(A)).toEqual(["Milk"]);
    expect(plaintext(cloud, A)).toEqual([]);
    expect(json(cloud, A, "list.json").v).toBe(3);
    expect(json(cloud, A, `members/${alice.me.identity.memberId}.json`).v).toBe(2);
    // the email is still shown, from the provider's access list
    await A.checkAccess();
    expect(A.emailOf(carol.me.identity.memberId)).toBe("carol@example.com");
    expect(A.emailOf(alice.me.identity.memberId)).toBe("alice@example.com");
  });
});

describe("upgrade of a v2 list in place (FORMAT.md § 8.7)", () => {
  async function v2List() {
    const cloud = new MemoryCloud();
    const [alice, bob, carol, dave] = (await Promise.all(["alice", "bob", "carol", "dave"].map((n) => actor(cloud, n)))) as [
      Actor,
      Actor,
      Actor,
      Actor,
    ];
    const stores = { alice: new MemoryStore(), bob: new MemoryStore() };
    // "old code": a list as v2 clients made it
    const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Groceries", { createVersion: 2, store: stores.alice });
    await A.invite("bob@example.com");
    const B = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP, { store: stores.bob });
    await A.sync();
    await A.admitPending();
    await B.sync();
    await add(A, "Milk");
    await add(B, "Bread");
    await A.invite("carol@example.com"); // pending: carol opened the list but nobody admitted her yet
    await ListEngine.open(carol.adapter, A.folder, carol.me, TASKS_APP);
    await A.sync();
    await B.sync();
    return { cloud, alice, bob, carol, dave, stores, A, B };
  }

  it("the owner's next sync removes every address; members keep the list, the tasks and their membership", async () => {
    const { cloud, alice, bob, carol, stores, A } = await v2List();
    expect((await A.sync()).format).toBe(2);
    expect(plaintext(cloud, A).sort()).toEqual(
      [
        `members/${alice.me.identity.memberId}.json`,
        `members/${bob.me.identity.memberId}.json`,
        `members/${carol.me.identity.memberId}.json`,
        `membership/${alice.me.device.deviceId}.jsonl`,
      ].sort(),
    );
    const before = { titles: titles(A), active: (await A.sync()).active, owner: A.owner, epoch: A.epoch };

    // "new code", same devices: the owner opens the list
    const A2 = await ListEngine.open(alice.adapter, A.folder, alice.me, TASKS_APP, { store: stores.alice, autoUpgrade: true });
    const ra = await A2.sync();
    expect(ra.format).toBe(3);
    expect(ra.issues).toEqual([]);
    expect(plaintext(cloud, A2)).toEqual([]);
    expect([...cloud.rawFiles(A.folder.id).keys()].filter((p) => p.startsWith("archive/"))).toHaveLength(1);
    expect(json(cloud, A2, `members/${alice.me.identity.memberId}.json`).v).toBe(2);
    expect([titles(A2), ra.active, A2.owner, A2.epoch]).toEqual([before.titles, before.active, before.owner, before.epoch]);

    // Bob's updated client: same list, nothing to do; it replaces its own (archived) member document
    const B2 = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP, { store: stores.bob });
    const rb = await B2.sync();
    expect([rb.issues, rb.format, rb.active, titles(B2)]).toEqual([[], 3, before.active, before.titles]);
    expect(json(cloud, B2, `members/${bob.me.identity.memberId}.json`).v).toBe(2);
    await add(B2, "Eggs");
    await A2.sync();
    expect(titles(A2)).toEqual(["Bread", "Eggs", "Milk"]);
    expect(plaintext(cloud, A2)).toEqual([]);

    // the pending invitee joins with the new client and is admitted on the archived (v2) invitation
    const C = await ListEngine.open(carol.adapter, A.folder, carol.me, TASKS_APP);
    expect(C.hasKey()).toBe(false);
    expect((await C.sync()).issues).toEqual([]); // cannot read the archive yet: waits silently
    expect(json(cloud, C, `members/${carol.me.identity.memberId}.json`).v).toBe(2);
    const pending = (await A2.sync()).pending;
    expect(pending.map((p) => [p.memberId, p.admissible, p.reason])).toEqual([[carol.me.identity.memberId, true, "ok"]]);
    expect(await A2.admitPending()).toEqual([carol.me.identity.memberId]);
    const rc = await C.sync();
    expect([rc.issues, rc.owner, titles(C)]).toEqual([[], alice.me.identity.memberId, ["Bread", "Eggs", "Milk"]]);
    expect(rc.active).toEqual([alice.me.identity.memberId, bob.me.identity.memberId, carol.me.identity.memberId].sort());
    expect(plaintext(cloud, A2)).toEqual([]);
  });

  it("late v2 entries (a member that had not seen the upgrade) are archived again at the owner's next sync", async () => {
    const { cloud, alice, bob, dave, stores, A, B } = await v2List();
    const A2 = await ListEngine.open(alice.adapter, A.folder, alice.me, TASKS_APP, { store: stores.alice, autoUpgrade: true });
    expect(plaintext(cloud, A2)).toEqual([]);
    // Bob's engine still has the pre-upgrade view: it invites with an email in clear
    await B.invite("dave@example.com");
    expect(plaintext(cloud, A2)).toEqual([`membership/${bob.me.device.deviceId}.jsonl`]);
    const ra = await A2.sync();
    expect(ra.issues).toEqual([]);
    expect(plaintext(cloud, A2)).toEqual([]);
    expect([...cloud.rawFiles(A.folder.id).keys()].filter((p) => p.startsWith("archive/"))).toHaveLength(2);
    // Bob syncs: its chain continues across both archives; Dave's invitation still counts
    const rb = await B.sync();
    expect(rb.issues).toEqual([]);
    expect(rb.format).toBe(3);
    await B.invite("carol@example.com"); // now in v3 form
    expect(plaintext(cloud, A2)).toEqual([]);
    const D = await ListEngine.open(dave.adapter, A.folder, dave.me, TASKS_APP);
    await A2.sync();
    expect(await A2.admitPending()).toEqual([dave.me.identity.memberId]);
    expect((await D.sync()).issues).toEqual([]);
    expect(titles(D)).toEqual(["Bread", "Milk"]);
  });

  it("an explicit upgrade() does the same; non-owners never upgrade; v3 entries are refused in a list created in v3 only as v2", async () => {
    const { cloud, alice, bob, stores, A } = await v2List();
    const B2 = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP, { store: stores.bob, autoUpgrade: true });
    expect((await B2.sync()).format).toBe(2); // Bob is not the owner
    await expect(B2.upgrade()).rejects.toThrow(/only the owner/);
    expect(plaintext(cloud, A).length).toBeGreaterThan(0);
    const A2 = await ListEngine.open(alice.adapter, A.folder, alice.me, TASKS_APP, { store: stores.alice });
    expect((await A2.sync()).format).toBe(2); // no autoUpgrade
    expect(await A2.upgrade()).toBe(true);
    expect(await A2.upgrade()).toBe(false);
    expect(plaintext(cloud, A2)).toEqual([]);
    expect((await B2.sync()).format).toBe(3);
    // a v2 client would now stop at once: the creator's member document is no longer of version 1
    expect(json(cloud, A2, `members/${alice.me.identity.memberId}.json`).v).toBe(2);
  });
});
