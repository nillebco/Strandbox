/** The kernel is generic: same engine, a non-task schema (kvnotes), plus AppSpec validation. */
import { checkAppSpec, ListEngine, UnsupportedAppError } from "@strandbox/core";
import { canonicalize, fingerprint, fromUtf8, generateDevice, generateIdentity } from "@strandbox/crypto";
import { TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { actor, MemoryCloud } from "../src/helpers.js";
import { KV_APP, kvAppend, kvPut, kvRemove } from "../src/kv.js";

describe("generic kernel", () => {
  it("runs a second domain (kvnotes) on the same kernel", async () => {
    const cloud = new MemoryCloud();
    const alice = await actor(cloud, "alice");
    const bob = await actor(cloud, "bob");
    const A = await ListEngine.create(alice.adapter, alice.me, KV_APP, "notebook");
    const manifest = JSON.parse(fromUtf8(await alice.adapter.read({ folder: A.folder, path: "list.json" })));
    expect(manifest.app).toEqual({ id: "kvnotes", schema: 1 });
    await A.transact((d) => kvPut(d, "wifi", "guests"));
    await A.invite("bob@example.com");
    const B = await ListEngine.open(bob.adapter, A.folder, bob.me, KV_APP);
    await A.sync();
    expect(await A.admitPending()).toEqual([bob.me.identity.memberId]);
    await B.sync();
    await B.transact((d) => kvAppend(d, "bob was here"));
    await A.transact((d) => kvPut(d, "tmp", "x"));
    await A.transact((d) => kvRemove(d, "tmp"));
    expect(await A.transact((d) => kvRemove(d, "tmp"))).toBe(false); // empty transaction
    await A.sync();
    await B.sync();
    expect(canonicalize(A.state())).toBe(canonicalize(B.state()));
    expect(A.state()).toMatchObject({ entries: { wifi: "guests" }, journal: ["bob was here"] });
    expect(A.state()).not.toHaveProperty("tasks");
  });
  it("refuses to open a list of another application, before any write", async () => {
    const cloud = new MemoryCloud();
    const alice = await actor(cloud, "alice");
    const bob = await actor(cloud, "bob");
    const A = await ListEngine.create(alice.adapter, alice.me, KV_APP, "notebook");
    await alice.adapter.share(A.folder, "bob@example.com");
    const before = [...cloud.rawFiles(A.folder.id).keys()].sort();
    await expect(ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP)).rejects.toBeInstanceOf(UnsupportedAppError);
    await expect(ListEngine.open(bob.adapter, A.folder, bob.me, { ...KV_APP, schema: 2 })).rejects.toThrow(/unsupported schema/);
    expect([...cloud.rawFiles(A.folder.id).keys()].sort()).toEqual(before);
  });
  it("validates AppSpec", () => {
    expect(() => checkAppSpec({ id: "Tasks", schema: 1, roots: {} })).toThrow();
    expect(() => checkAppSpec({ id: "tasks", schema: 0, roots: {} })).toThrow();
    expect(() => checkAppSpec({ id: "tasks", schema: 1, roots: { settings: "map" } })).toThrow(/reserved/);
  });
});

describe("storage capabilities (FORMAT.md § 10.4)", () => {
  it("without attestation, admission needs the invitee's fingerprint and is never automatic; no access list is reported as such", async () => {
    const cloud = new MemoryCloud();
    const caps = { attestation: false, accessList: false, createOnly: true };
    const mk = async (name: string) => ({
      adapter: cloud.addAccount({ accountId: `acct-${name}`, email: `${name}@example.com` }, caps),
      me: { identity: await generateIdentity(), device: generateDevice() },
    });
    const words = (m: { me: { identity: { edPub: Uint8Array; ageRecipient: string } } }) =>
      fingerprint(m.me.identity.edPub, m.me.identity.ageRecipient).join(" ");
    const alice = await mk("alice");
    const bob = await mk("bob");
    const A = await ListEngine.create(alice.adapter, alice.me, KV_APP, "notebook");
    await A.invite("bob@example.com");
    await alice.adapter.share(A.folder, "bob@example.com");
    const B = await ListEngine.open(bob.adapter, A.folder, bob.me, KV_APP);
    const r = await A.sync();
    expect(r.pending).toEqual([
      { memberId: bob.me.identity.memberId, admissible: false, reason: "fingerprint confirmation required", email: "bob@example.com" },
    ]);
    expect(r.accessWithoutKey).toBeNull();
    expect(await A.checkAccess()).toBeNull();
    expect(await A.admitPending()).toEqual([]);
    await expect(A.admit(bob.me.identity.memberId)).rejects.toThrow(/fingerprint confirmation required/);
    await expect(A.admit(bob.me.identity.memberId, words(alice))).rejects.toThrow(/fingerprint mismatch/);
    await A.admit(bob.me.identity.memberId, `  ${words(bob).toUpperCase()} `);
    expect((await B.sync()).active).toEqual([alice.me.identity.memberId, bob.me.identity.memberId].sort());
    expect(B.hasKey()).toBe(true);
  });
});
