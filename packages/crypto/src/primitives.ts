import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { b64, concat, fromB64, hex, utf8 } from "./encoding.js";
import { canonicalBytes } from "./jcs.js";

/** Randomness: crypto.getRandomValues only. */
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export const sha256 = (b: Uint8Array): Uint8Array => nobleSha256(b);
export const sha256Hex = (b: Uint8Array): string => hex(nobleSha256(b));

export const XNONCE_LEN = 24;
export const KEY_LEN = 32;

export function aeadSeal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
  return xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
}
/** Throws if authentication fails. */
export function aeadOpen(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Uint8Array {
  return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
}

export function hkdfSha256(ikm: Uint8Array, info: string, length = 32, salt: Uint8Array = new Uint8Array(0)): Uint8Array {
  return hkdf(nobleSha256, ikm, salt, utf8(info), length);
}

export const ed25519PublicKey = (seed: Uint8Array): Uint8Array => ed25519.getPublicKey(seed);

/** Signature contexts (domain separation). */
export type SigKind = "log" | "membership" | "member" | "list" | "listkey";

/** Signed message = "strandbox/v1/<kind>\n" || JCS(object without "sig"). */
export function signingMessage(kind: SigKind, obj: Record<string, unknown>, ver: 1 | 2 = 1): Uint8Array {
  const { sig: _ignored, ...rest } = obj;
  return concat(utf8(`strandbox/v${ver}/${kind}\n`), canonicalBytes(rest));
}

export function signObject<T extends Record<string, unknown>>(
  kind: SigKind,
  obj: T,
  seed: Uint8Array,
  ver: 1 | 2 = 1,
): T & { sig: string } {
  const sig = ed25519.sign(signingMessage(kind, obj, ver), seed);
  return { ...obj, sig: b64(sig) };
}

export function verifyObject(kind: SigKind, obj: Record<string, unknown>, pub: Uint8Array, ver: 1 | 2 = 1): boolean {
  const sig = obj.sig;
  if (typeof sig !== "string") return false;
  try {
    const s = fromB64(sig);
    if (s.length !== 64) return false;
    return ed25519.verify(s, signingMessage(kind, obj, ver), pub);
  } catch {
    return false;
  }
}
