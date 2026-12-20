import { describe, expect, it } from "vitest";
import { archiveId, b64, emailDigest, fromB64, normalizeEmail, openArchive, sealArchive, utf8 } from "../src/index.js";

describe("format v3: email digests and archives", () => {
  it("normalizes only ASCII whitespace and ASCII case", () => {
    expect(normalizeEmail("  Alice@Example.COM\t\n")).toBe("alice@example.com");
    expect(normalizeEmail(" Bob@X.org")).toBe(" bob@x.org"); // no-break space is not ASCII whitespace
    expect(normalizeEmail("ÉLodie@x.org")).toBe("Élodie@x.org"); // non-ASCII letters keep their case
  });
  it("the digest is per list, case- and whitespace-insensitive, 32 bytes, and hides the address", () => {
    const a = emailDigest("aaaaaaaaaaaaaaaaaaaaaaaaaa", "alice@example.com");
    expect(emailDigest("aaaaaaaaaaaaaaaaaaaaaaaaaa", " ALICE@example.com ")).toBe(a);
    expect(emailDigest("bbbbbbbbbbbbbbbbbbbbbbbbbb", "alice@example.com")).not.toBe(a);
    expect(fromB64(a)).toHaveLength(32);
    expect(a).not.toMatch(/alice|example/i);
  });
  it("an archive opens only with its key and its own envelope fields", () => {
    const key = new Uint8Array(32).fill(7);
    const env = sealArchive(key, { listId: "l", epoch: "e_x", kid: "k_y" }, utf8("plain"));
    expect(new TextDecoder().decode(openArchive(key, env))).toBe("plain");
    expect(() => openArchive(new Uint8Array(32).fill(8), env)).toThrow();
    expect(() => openArchive(key, { ...env, epoch: "e_z" })).toThrow();
    expect(archiveId(utf8("x"))).toMatch(/^a_[a-z2-7]{26}$/);
    expect(b64(new Uint8Array(0))).toBe("");
  });
});
