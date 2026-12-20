import { StorageAccessError, StorageConflictError } from "@strandbox/core";
import { describe, expect, it } from "vitest";
import { MemoryCloud } from "../src/index.js";

const b = (s: string) => new TextEncoder().encode(s);

describe("MemoryAdapter", () => {
  it("rev, concurrency control, modifiedBy, sharing and listAccess", async () => {
    const cloud = new MemoryCloud();
    const a = cloud.addAccount({ accountId: "A", email: "a@example.org" });
    const z = cloud.addAccount({ accountId: "Z", email: "z@example.org" });
    const f = await a.createFolder("list");
    const m1 = await a.write(f, "log/d_x.jsonl", b("1\n"));
    await expect(a.write(f, "log/d_x.jsonl", b("2\n"))).rejects.toBeInstanceOf(StorageConflictError);
    await expect(a.write(f, "log/d_x.jsonl", b("2\n"), "r999")).rejects.toBeInstanceOf(StorageConflictError);
    const m2 = await a.write(f, "log/d_x.jsonl", b("1\n2\n"), m1.rev);
    expect(m2.rev).not.toBe(m1.rev);
    await expect(z.list(f, "")).rejects.toBeInstanceOf(StorageAccessError);
    await a.share(f, "Z@example.org");
    expect((await z.pickFolder()).id).toBe(f.id);
    await z.write(f, "members/zz.json", b("{}"));
    const metas = await a.list(f, "members");
    expect(metas[0]?.modifiedBy).toEqual({ accountId: "Z", email: "z@example.org" });
    expect((await a.listAccess(f)).map((x) => x.accountId)).toEqual(["A", "Z"]);
    let changes = 0;
    const un = a.watch(f, () => changes++);
    await z.write(f, "log/d_z.jsonl", b("x\n"));
    un?.();
    expect(changes).toBe(1);
    await a.unshare(f, "z@example.org");
    await expect(z.read({ folder: f, path: "list.json" })).rejects.toBeInstanceOf(StorageAccessError);
    await a.appData().write("identity.enc", b("encrypted"));
    expect(await z.appData().read("identity.enc")).toBeNull();
    expect(new TextDecoder().decode((await a.appData().read("identity.enc")) as Uint8Array)).toBe("encrypted");
  });
});
