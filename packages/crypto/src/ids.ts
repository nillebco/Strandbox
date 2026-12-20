import { b32, utf8 } from "./encoding.js";
import { randomBytes, sha256 } from "./primitives.js";

/** member-id = base32 (lowercase, no padding) of the first 15 bytes of SHA-256(Ed25519 public key). 24 characters. */
export const memberIdFromPub = (edPub: Uint8Array): string => b32(sha256(edPub).slice(0, 15));
/** device-id = "d_" + base32 of the first 10 bytes of SHA-256(device Ed25519 public key). */
export const deviceIdFromPub = (devPub: Uint8Array): string => `d_${b32(sha256(devPub).slice(0, 10))}`;
/** list_id = 128 random bits in base32. */
export const newListId = (): string => b32(randomBytes(16));
/** ntfy topic = 128 random bits in base32. */
export const newNtfyTopic = (): string => b32(randomBytes(16));

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** ULID (e.g. task id): 48 bits of ms time + 80 random bits, Crockford base32. */
export function ulid(now: number = Date.now(), rnd: Uint8Array = randomBytes(10)): string {
  let t = now;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let bits = 0n;
  for (const b of rnd) bits = (bits << 8n) | BigInt(b);
  let r = "";
  for (let i = 0; i < 16; i++) {
    r = CROCKFORD[Number(bits & 31n)] + r;
    bits >>= 5n;
  }
  return time + r;
}

/** Genesis string of the prev field for a given log. */
export const genesisPrevInput = (kind: "log" | "membership", listId: string, deviceId: string): Uint8Array =>
  utf8(`strandbox/v1/${kind}\n${listId}\n${deviceId}`);
