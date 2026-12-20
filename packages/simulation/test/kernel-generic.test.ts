/** The kernel is generic: same engine, a non-task schema (kvnotes), plus AppSpec validation. */
import { checkAppSpec, ListEngine, UnsupportedAppError } from "@strandbox/core";
import { canonicalize, fromUtf8 } from "@strandbox/crypto";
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
