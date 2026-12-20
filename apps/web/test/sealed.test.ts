import { generateIdentity, utf8 } from "@strandbox/crypto";
import { describe, expect, it } from "vitest";
import { MemoryKv, Vault } from "../src/sealed.js";

const contains = (hay: Uint8Array, needle: string) => new TextDecoder("latin1").decode(hay).includes(needle);

describe("sealed local store (proposal 0004)", () => {
  it("round-trips values, and nothing readable is at rest", async () => {
    const kv = new MemoryKv();
    const id = await generateIdentity();
    const v = new Vault(id, kv);
    const s = v.store("list/f1/");
    await s.put("raw/log/d_x.jsonl", utf8("secret task title"));
    await v.put("lists", [{ name: "Groceries" }]);
    expect(new TextDecoder().decode((await s.get("raw/log/d_x.jsonl")) as Uint8Array)).toBe("secret task title");
    expect(await v.get("lists")).toEqual([{ name: "Groceries" }]);
    expect(await s.keys("raw/")).toEqual(["raw/log/d_x.jsonl"]);
    for (const [k, val] of kv.m) {
      expect(k.startsWith(`sealed/${id.memberId}/`)).toBe(true);
      expect(contains(val as Uint8Array, "secret") || contains(val as Uint8Array, "Groceries")).toBe(false);
    }
  });

  it("another identity, a moved value or a tampered value reads as absent", async () => {
    const kv = new MemoryKv();
    const a = new Vault(await generateIdentity(), kv);
    const s = a.store("p/");
    await s.put("x", utf8("1"));
    await s.put("y", utf8("2"));
    const [kx, ky] = [...kv.m.keys()].sort() as [string, string];
    // value of x copied under y: the AAD names the key, so it does not open
    kv.m.set(ky, kv.m.get(kx));
    expect(await s.get("y")).toBeNull();
    const t = (kv.m.get(kx) as Uint8Array).slice();
    t[t.length - 1] = (t[t.length - 1] as number) ^ 1;
    kv.m.set(kx, t);
    expect(await s.get("x")).toBeNull();
    const other = await generateIdentity();
    await s.put("z", utf8("3"));
    const kz = [...kv.m.keys()].find((k) => k.endsWith("/p/z")) as string;
    const b = new Vault(other, kv);
    kv.m.set(`sealed/${other.memberId}/p/z`, kv.m.get(kz));
    expect(await b.store("p/").get("z")).toBeNull();
  });

  it("moves a store to another prefix", async () => {
    const v = new Vault(await generateIdentity(), new MemoryKv());
    const s = v.store("tmp/");
    await s.put("a", utf8("A"));
    const t = await s.moveTo("final/");
    expect(await s.keys("")).toEqual([]);
    expect(new TextDecoder().decode((await t.get("a")) as Uint8Array)).toBe("A");
  });
});
