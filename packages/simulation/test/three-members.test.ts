import { buildMemberDoc, deviceEntry, digestAccount, ListEngine, StorageAccessError } from "@strandbox/core";
import { canonicalize, generateDevice, generateIdentity, utf8 } from "@strandbox/crypto";
import { canonicalState, createTask, setDone, setTaskField, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { actor, MemoryCloud } from "../src/helpers.js";

const titles = (e: ListEngine) =>
  Object.values(canonicalState(e.doc).tasks)
    .filter((t) => !t.deleted)
    .map((t) => t.title)
    .sort();

describe("3-member simulation on storage-memory", () => {
  it("invite → admit (modifiedBy) → concurrent writes → removal (new epoch) → tampering rejected", async () => {
    const cloud = new MemoryCloud();
    const [alice, bob, carol, mallory] = await Promise.all(["alice", "bob", "carol", "mallory"].map((n) => actor(cloud, n)));
    if (!alice || !bob || !carol || !mallory) throw new Error("setup");

    // --- creation
    const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Groceries");
    expect(A.listName()).toBe("Groceries");
    let milk = "";
    await A.transact((d) => {
      milk = createTask(d, { title: "Milk", labels: ["groceries"] });
    });
    expect(canonicalState(A.doc).settings.ntfy_topic).toMatch(/^[a-z2-7]{26}$/);

    // no plaintext title in storage
    for (const f of cloud.exportFolder(A.folder.id).files) expect(new TextDecoder().decode(f.data)).not.toContain("Milk");

    // --- inviting Bob
    await A.invite("bob@example.com");
    const B = await ListEngine.open(bob.adapter, await bob.adapter.pickFolder(), bob.me, TASKS_APP);
    expect(B.hasKey()).toBe(false);
    expect(titles(B)).toEqual([]);

    // Mallory gets access outside the protocol (manual share) and tries two impersonations
    await alice.adapter.share(A.folder, "mallory@example.com");
    const M = await ListEngine.open(mallory.adapter, A.folder, mallory.me, TASKS_APP); // writes members/<mallory>.json
    expect(M.hasKey()).toBe(false);
    // 2nd impersonation: a document declaring Carol's email, but written from Mallory's account
    const fakeId = await generateIdentity();
    const forged = buildMemberDoc(
      fakeId,
      [digestAccount(A.listId, { provider: "memory", account_id: "acct-carol", email: "carol@example.com" })],
      [deviceEntry(mallory.me.device, "2026-12-19T10:00:00Z")],
    );
    await mallory.adapter.write(A.folder, `members/${fakeId.memberId}.json`, utf8(`${canonicalize(forged)}\n`));
    await A.invite("carol@example.com");

    const rep = await A.sync();
    const pend = Object.fromEntries(rep.pending.map((p) => [p.memberId, p]));
    expect(pend[bob.me.identity.memberId]?.admissible).toBe(true);
    expect(pend[mallory.me.identity.memberId]?.reason).toMatch(/invitation/);
    expect(pend[fakeId.memberId]?.reason).toMatch(/modifiedBy/);
    expect(await A.admitPending()).toEqual([bob.me.identity.memberId]);

    // access-without-key detection: Mallory has provider-side access without being a member
    // (Carol is invited but not admitted yet: she shows up too)
    expect(((await A.checkAccess()) ?? []).map((a) => a.accountId)).toEqual(["acct-mallory", "acct-carol"]);
    await alice.adapter.unshare(A.folder, "mallory@example.com");

    await B.sync();
    expect(B.hasKey()).toBe(true);
    expect(titles(B)).toEqual(["Milk"]);
    expect(B.listName()).toBe("Groceries");

    // --- Carol joins, admitted by Bob (any existing member can admit)
    const C = await ListEngine.open(carol.adapter, A.folder, carol.me, TASKS_APP);
    await B.sync();
    expect(await B.admitPending()).toEqual([carol.me.identity.memberId]);
    await C.sync();
    expect(titles(C)).toEqual(["Milk"]);
    expect((await A.sync()).active).toHaveLength(3);

    // --- concurrent writes (nobody syncs in between)
    await A.transact((d) => setTaskField(d, milk, "title", "Oat milk"));
    await B.transact((d) => setDone(d, milk));
    await C.transact((d) => {
      createTask(d, { title: "Bread" });
    });
    await B.transact((d) => {
      createTask(d, { title: "Eggs 🥚", priority: 3 });
    });
    for (const e of [C, A, B, A, C]) await e.sync();
    const sA = canonicalize(canonicalState(A.doc));
    expect(canonicalize(canonicalState(B.doc))).toBe(sA);
    expect(canonicalize(canonicalState(C.doc))).toBe(sA);
    expect(titles(A)).toEqual(["Bread", "Eggs 🥚", "Oat milk"]);
    expect(canonicalState(A.doc).tasks[milk]?.done).toBe(true);

    // --- Alice removes Carol
    const topic1 = canonicalState(A.doc).settings.ntfy_topic;
    const epoch = (await A.remove(carol.me.identity.memberId, { rotate: true })) as string;
    expect(epoch).toMatch(/^e_[a-z2-7]{32}$/);
    expect(canonicalState(A.doc).settings.ntfy_topic).not.toBe(topic1);
    await expect(C.sync()).rejects.toBeInstanceOf(StorageAccessError); // provider-side unshare
    // Carol has no wrap for the new epoch
    const files = [...cloud.rawFiles(A.folder.id).keys()];
    const wrapped = files.filter((f) => f.startsWith(`keys/${epoch}/`)).map((f) => f.split("/")[3]);
    expect(wrapped.sort()).toEqual([`${alice.me.identity.memberId}.age`, `${bob.me.identity.memberId}.age`].sort());

    await B.sync();
    expect(B.epoch).toBe(epoch);
    await B.transact((d) => {
      createTask(d, { title: "Secret after removal" });
    });
    await A.sync();
    expect(titles(A)).toContain("Secret after removal");
    // Carol, even with a raw copy of the folder, cannot decrypt the new epoch
    expect(C.hasKey(epoch)).toBe(false);

    // --- tampering
    const bobLog = `log/${bob.me.device.deviceId}.jsonl`;
    const raw = cloud.rawFiles(A.folder.id).get(bobLog)?.data as Uint8Array;
    const text = new TextDecoder().decode(raw);
    const lines = text.trimEnd().split("\n");
    const o = JSON.parse(lines[0] as string);
    o.ts = "2030-01-01T00:00:00Z"; // alters a signed line
    lines[0] = canonicalize(o);
    cloud.tamper(A.folder.id, bobLog, utf8(`${lines.join("\n")}\n`));
    // Bob rewrites Alice's log (he has provider-side write access)
    const aliceLog = `log/${alice.me.device.deviceId}.jsonl`;
    const aliceRaw = cloud.rawFiles(A.folder.id).get(aliceLog);
    await bob.adapter.write(A.folder, aliceLog, utf8('{"v":2}\n'), aliceRaw?.rev);

    // A new device of Alice re-reads everything: tampered lines and what follows are rejected and reported
    const A2 = await ListEngine.open(alice.adapter, A.folder, { identity: alice.me.identity, device: generateDevice() }, TASKS_APP);
    const r = await A2.sync();
    const bad = r.issues.map((i) => `${i.path}:${i.line}:${i.reason}`);
    expect(bad).toContain(`${bobLog}:1:invalid signature`);
    expect(bad.some((b) => b.startsWith(`${aliceLog}:1:`))).toBe(true);
    expect(titles(A2)).toEqual(["Bread"]); // only Carol's lines (genesis epoch, within the rotation cutoff) remain valid
    expect(cloud.rawFiles(A.folder.id).get(aliceLog)?.modifiedBy.accountId).toBe("acct-bob");
  });
});
