import { describe, expect, it } from "vitest";
import {
  addPrfWrap,
  aeadOpen,
  aeadSeal,
  b32,
  bundleOf,
  canonicalize,
  deviceFromSeed,
  fingerprint,
  generateDevice,
  generateIdentity,
  generateListKey,
  generateRecoveryKey,
  hex,
  identityFromBundle,
  kekFromPrf,
  kekFromRecovery,
  memberIdFromPub,
  openIdentityWithPrf,
  openIdentityWithRecovery,
  PRF_SALT,
  recoveryKeyFromPhrase,
  recoveryKeyToPhrase,
  removeWrap,
  sealIdentity,
  sha256,
  signObject,
  ulid,
  unsealIdentityWithPrf,
  unsealIdentityWithRecovery,
  unwrapListKey,
  utf8,
  verifyObject,
  wrapListKey,
} from "../src/index.js";

const fakePrf = (n: number) => new Uint8Array(32).fill(n);

describe("JCS", () => {
  it("sorts keys and serializes raw UTF-8", () => {
    expect(canonicalize({ b: 1, a: "é", c: [true, null] })).toBe('{"a":"é","b":1,"c":[true,null]}');
  });
  it("refuses floats and undefined", () => {
    expect(() => canonicalize({ x: 1.5 })).toThrow();
    expect(() => canonicalize({ x: undefined })).toThrow();
  });
});

describe("Ed25519 signatures", () => {
  it("signs/verifies with domain separation", () => {
    const d = generateDevice();
    const o = signObject("log", { v: 1, seq: 1 }, d.seed);
    expect(verifyObject("log", o, d.pub)).toBe(true);
    expect(verifyObject("member", o, d.pub)).toBe(false);
    expect(verifyObject("log", { ...o, seq: 2 }, d.pub)).toBe(false);
    expect(verifyObject("log", o, generateDevice().pub)).toBe(false);
  });
});

describe("AEAD XChaCha20-Poly1305", () => {
  it("round trip, AAD bound", () => {
    const k = generateListKey();
    const n = new Uint8Array(24).fill(1);
    const ct = aeadSeal(k, n, utf8("secret"), utf8("aad"));
    expect(new TextDecoder().decode(aeadOpen(k, n, ct, utf8("aad")))).toBe("secret");
    expect(() => aeadOpen(k, n, ct, utf8("autre"))).toThrow();
  });
});

describe("identifiers", () => {
  it("member-id, device-id, ulid", () => {
    const d = deviceFromSeed(new Uint8Array(32).fill(3));
    expect(d.deviceId).toMatch(/^d_[a-z2-7]{16}$/);
    expect(memberIdFromPub(d.pub)).toMatch(/^[a-z2-7]{24}$/);
    const a = ulid(1000);
    const b = ulid(2000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
  });
});

describe("recovery key and KEK", () => {
  it("24-word BIP39 phrase, round trip, checksum", () => {
    const k = generateRecoveryKey();
    const p = recoveryKeyToPhrase(k);
    expect(p.split(" ")).toHaveLength(24);
    expect(recoveryKeyFromPhrase(`  ${p.toUpperCase()} `)).toEqual(k);
    const words = p.split(" ");
    words[0] = words[0] === "abandon" ? "ability" : "abandon";
    expect(() => recoveryKeyFromPhrase(words.join(" "))).toThrow();
  });
  it("KEK = HKDF-SHA256 of the PRF output (fixed fake PRF outputs)", () => {
    expect(kekFromPrf(fakePrf(1))).toEqual(kekFromPrf(fakePrf(1)));
    expect(kekFromPrf(fakePrf(1))).not.toEqual(kekFromPrf(fakePrf(2)));
    expect(kekFromPrf(fakePrf(1))).not.toEqual(kekFromRecovery(fakePrf(1)));
    expect(() => kekFromPrf(new Uint8Array(16))).toThrow();
    expect(hex(PRF_SALT)).toBe(hex(sha256(utf8("strandbox/v1/identity"))));
  });
  it("identity.enc: unlock with passkey or recovery key", async () => {
    const id = await generateIdentity();
    const rk = generateRecoveryKey();
    const file = sealIdentity(
      bundleOf(id),
      [
        { credentialId: "cred-A", prfOutput: fakePrf(7) },
        { credentialId: "cred-B", prfOutput: fakePrf(8) },
      ],
      rk,
    );
    expect(JSON.stringify(file)).not.toContain(id.ageIdentity);
    const b1 = openIdentityWithPrf(file, "cred-B", fakePrf(8));
    expect((await identityFromBundle(b1)).memberId).toBe(id.memberId);
    const b2 = openIdentityWithRecovery(file, rk);
    expect(b2.age_identity).toBe(id.ageIdentity);
    expect(() => openIdentityWithPrf(file, "cred-A", fakePrf(8))).toThrow();
    expect(() => openIdentityWithPrf(file, "cred-X", fakePrf(7))).toThrow();
    expect(() => openIdentityWithRecovery(file, generateRecoveryKey())).toThrow();
  });

  it("identity.enc: add, replace and remove a passkey wrap without re-encrypting the bundle", async () => {
    const id = await generateIdentity();
    const rk = generateRecoveryKey();
    const file = sealIdentity(bundleOf(id), [{ credentialId: "cred-A", prfOutput: fakePrf(7) }], rk);
    const { bundle, dek } = unsealIdentityWithRecovery(file, rk);
    expect(bundle.age_identity).toBe(id.ageIdentity);
    expect(hex(unsealIdentityWithPrf(file, "cred-A", fakePrf(7)).dek)).toBe(hex(dek));

    // add a second passkey: the bundle and the other wraps are untouched
    const added = addPrfWrap(file, dek, { credentialId: "cred-B", prfOutput: fakePrf(9) });
    expect(added.nonce).toBe(file.nonce);
    expect(added.ct).toBe(file.ct);
    expect(added.wraps.map((w) => w.credential_id ?? w.kind)).toEqual(["cred-A", "cred-B", "recovery"]);
    expect(added.wraps[0]).toEqual(file.wraps[0]);
    expect(added.wraps[2]).toEqual(file.wraps[1]);
    expect(file.wraps).toHaveLength(2); // the input is not modified
    expect(openIdentityWithPrf(added, "cred-B", fakePrf(9)).age_identity).toBe(id.ageIdentity);
    expect(openIdentityWithPrf(added, "cred-A", fakePrf(7)).age_identity).toBe(id.ageIdentity);
    expect(openIdentityWithRecovery(added, rk).age_identity).toBe(id.ageIdentity);

    // same credential, another PRF output (one passkey, another client): the wrap is replaced in place
    const replaced = addPrfWrap(added, dek, { credentialId: "cred-A", prfOutput: fakePrf(10) });
    expect(replaced.wraps.map((w) => w.credential_id ?? w.kind)).toEqual(["cred-A", "cred-B", "recovery"]);
    expect(openIdentityWithPrf(replaced, "cred-A", fakePrf(10)).age_identity).toBe(id.ageIdentity);
    expect(() => openIdentityWithPrf(replaced, "cred-A", fakePrf(7))).toThrow();
    expect(openIdentityWithPrf(replaced, "cred-B", fakePrf(9)).age_identity).toBe(id.ageIdentity);
    expect(openIdentityWithRecovery(replaced, rk).age_identity).toBe(id.ageIdentity);

    // remove: the others still open; the recovery wrap stays
    const removed = removeWrap(replaced, "cred-A");
    expect(removed.wraps.map((w) => w.credential_id ?? w.kind)).toEqual(["cred-B", "recovery"]);
    expect(() => openIdentityWithPrf(removed, "cred-A", fakePrf(10))).toThrow("no wrap for this passkey");
    expect(openIdentityWithPrf(removed, "cred-B", fakePrf(9)).age_identity).toBe(id.ageIdentity);
    expect(openIdentityWithRecovery(removeWrap(removed, "cred-B"), rk).age_identity).toBe(id.ageIdentity);
    expect(() => removeWrap(removed, "cred-A")).toThrow("no wrap for this passkey");

    // a wrap is only added with the key of this file, and needs a credential id
    const other = sealIdentity(bundleOf(await generateIdentity()), [], generateRecoveryKey());
    expect(() => addPrfWrap(other, dek, { credentialId: "cred-C", prfOutput: fakePrf(1) })).toThrow(
      "this key does not open this identity file",
    );
    expect(() => addPrfWrap(file, dek, { credentialId: "", prfOutput: fakePrf(1) })).toThrow("a passkey wrap needs a credential id");
  });

  it("identity.enc: a passkey added to a recovery-only identity opens it", async () => {
    const id = await generateIdentity();
    const rk = generateRecoveryKey();
    const file = sealIdentity(bundleOf(id), [], rk);
    const withKey = addPrfWrap(file, unsealIdentityWithRecovery(file, rk).dek, { credentialId: "cred-A", prfOutput: fakePrf(3) });
    expect(withKey.wraps.map((w) => w.kind)).toEqual(["prf", "recovery"]);
    expect(openIdentityWithPrf(withKey, "cred-A", fakePrf(3)).age_identity).toBe(id.ageIdentity);
  });
});

describe("list key wrapped with age", () => {
  it("signed wrap, checks", async () => {
    const alice = await generateIdentity();
    const bob = await generateIdentity();
    const key = generateListKey();
    const data = await wrapListKey(alice, bob, "L1", 2, key);
    const pubs = (id: string) => (id === alice.memberId ? alice.edPub : null);
    expect((await unwrapListKey(bob, data, { listId: "L1", epoch: 2 }, pubs)).key).toEqual(key);
    await expect(unwrapListKey(bob, data, { listId: "L1", epoch: 3 }, pubs)).rejects.toThrow();
    await expect(unwrapListKey(bob, data, { listId: "L2", epoch: 2 }, pubs)).rejects.toThrow();
    await expect(unwrapListKey(bob, data, { listId: "L1", epoch: 2 }, () => null)).rejects.toThrow();
    await expect(unwrapListKey(alice, data, { listId: "L1", epoch: 2 }, pubs)).rejects.toThrow();
  });
});

describe("fingerprint", () => {
  it("6 deterministic words", async () => {
    const id = await generateIdentity();
    const f = fingerprint(id.edPub, id.ageRecipient);
    expect(f).toHaveLength(6);
    expect(fingerprint(id.edPub, id.ageRecipient)).toEqual(f);
    expect(b32(new Uint8Array([0xff]))).toBe("74");
  });
});
