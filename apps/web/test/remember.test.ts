import { randomBytes } from "@strandbox/crypto";
import { describe, expect, it } from "vitest";
import { REMEMBER_MAX_IDLE_DAYS, RememberedDevice } from "../src/remember.js";
import { MemoryKv } from "../src/sealed.js";

const DAY = 24 * 60 * 60 * 1000;
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

describe("remember this device (proposal 0005)", () => {
  it("seals and opens the DEK; the key is a non-extractable CryptoKey and nothing readable is at rest", async () => {
    const kv = new MemoryKv();
    const r = new RememberedDevice(kv);
    const dek = randomBytes(32);
    await r.save("m_alice", dek);
    const key = kv.m.get("remember/key") as CryptoKey;
    expect(key).toBeInstanceOf(CryptoKey);
    expect(key.extractable).toBe(false);
    expect(key.algorithm.name).toBe("AES-GCM");
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
    const stored = JSON.stringify(kv.m.get("remember/session"), (_k, v) => (v instanceof Uint8Array ? hex(v) : v));
    expect(stored).not.toContain(hex(dek));
    expect(stored).not.toContain(Buffer.from(dek).toString("base64"));
    const opened = await r.open();
    expect(opened?.memberId).toBe("m_alice");
    expect(hex(opened?.dek as Uint8Array)).toBe(hex(dek));
  });

  it("expires after the idle limit, and a use pushes the limit back", async () => {
    const kv = new MemoryKv();
    let now = 1_000_000_000_000;
    const r = new RememberedDevice(kv, () => now);
    await r.save("m", randomBytes(32));
    now += (REMEMBER_MAX_IDLE_DAYS - 1) * DAY;
    expect(await r.open()).not.toBeNull(); // a silent unlock is a use
    now += (REMEMBER_MAX_IDLE_DAYS - 1) * DAY;
    await r.touch();
    now += (REMEMBER_MAX_IDLE_DAYS - 1) * DAY;
    expect(await r.open()).not.toBeNull();
    now += REMEMBER_MAX_IDLE_DAYS * DAY + 1;
    expect(await r.open()).toBeNull();
    expect(kv.m.size).toBe(0);
  });

  it("is cleared by clear() (Lock), and a tampered or moved record reads as absent and is removed", async () => {
    const kv = new MemoryKv();
    const r = new RememberedDevice(kv);
    await r.save("m", randomBytes(32));
    await r.clear();
    expect(kv.m.size).toBe(0);
    expect(await r.open()).toBeNull();

    await r.save("m", randomBytes(32));
    const s = kv.m.get("remember/session") as { memberId: string; ct: Uint8Array };
    kv.m.set("remember/session", { ...s, memberId: "m_other" }); // the member id is in the AAD
    expect(await r.open()).toBeNull();
    expect(kv.m.size).toBe(0);

    await r.save("m", randomBytes(32));
    const t = kv.m.get("remember/session") as { ct: Uint8Array };
    const ct = t.ct.slice();
    ct[0] = (ct[0] as number) ^ 1;
    kv.m.set("remember/session", { ...t, ct });
    expect(await r.open()).toBeNull();

    // a record without its key (or the reverse) is useless and removed
    await r.save("m", randomBytes(32));
    kv.m.delete("remember/key");
    expect(await r.open()).toBeNull();
    expect(kv.m.size).toBe(0);
  });

  it("a new save replaces the key, so an old record cannot be opened with the new key", async () => {
    const kv = new MemoryKv();
    const r = new RememberedDevice(kv);
    await r.save("m", randomBytes(32));
    const old = kv.m.get("remember/session");
    const second = randomBytes(32);
    await r.save("m", second);
    expect(hex((await r.open())?.dek as Uint8Array)).toBe(hex(second));
    kv.m.set("remember/session", old);
    expect(await r.open()).toBeNull();
  });
});
