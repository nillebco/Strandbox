/** Format v3 helpers: per-list email digests and the archive envelope (FORMAT.md § 1, § 8.7). */
import { b32, b64, concat, fromB64, utf8 } from "./encoding.js";
import { canonicalBytes } from "./jcs.js";
import { aeadOpen, aeadSeal, hkdfSha256, randomBytes, sha256, XNONCE_LEN } from "./primitives.js";

/** Strips ASCII whitespace at both ends and lower-cases ASCII letters, nothing else (identical in Python). */
export function normalizeEmail(email: string): string {
  const ws = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
  let a = 0;
  let b = email.length;
  while (a < b && ws(email.charCodeAt(a))) a++;
  while (b > a && ws(email.charCodeAt(b - 1))) b--;
  return email.slice(a, b).replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** email-digest(list_id, email) = b64(HKDF-SHA256(ikm = normalize(email), salt = list_id, info = "strandbox/v3/email-digest")). */
export const emailDigest = (listId: string, email: string): string =>
  b64(hkdfSha256(utf8(normalizeEmail(email)), "strandbox/v3/email-digest", 32, utf8(listId)));

/** archive-id = "a_" + b32(SHA-256(bytes of the archive file)[0:16]). */
export const archiveId = (file: Uint8Array): string => `a_${b32(sha256(file).slice(0, 16))}`;

export interface ArchiveEnvelope {
  v: 3;
  list_id: string;
  epoch: string;
  kid: string;
  nonce: string;
  ct: string;
}
const archiveAad = (listId: string, epoch: string, kid: string) =>
  concat(utf8("strandbox/v3/archive\n"), canonicalBytes({ epoch, kid, list_id: listId }));

/** Seals the archive plaintext (`JCS(plain)`) under an epoch key; returns the envelope object. */
export function sealArchive(
  key: Uint8Array,
  p: { listId: string; epoch: string; kid: string },
  plain: Uint8Array,
  nonce: Uint8Array = randomBytes(XNONCE_LEN),
): ArchiveEnvelope {
  return {
    v: 3,
    list_id: p.listId,
    epoch: p.epoch,
    kid: p.kid,
    nonce: b64(nonce),
    ct: b64(aeadSeal(key, nonce, plain, archiveAad(p.listId, p.epoch, p.kid))),
  };
}
/** Throws if authentication fails. */
export const openArchive = (key: Uint8Array, env: ArchiveEnvelope): Uint8Array =>
  aeadOpen(key, fromB64(env.nonce), fromB64(env.ct), archiveAad(env.list_id, env.epoch, env.kid));
