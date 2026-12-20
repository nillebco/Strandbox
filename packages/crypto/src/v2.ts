/** Format v2 helpers: tagged hashes, content-addressed epoch ids, key ids, list-key envelopes. */
import * as age from "age-encryption";
import { b32, b64, concat, fromB64, fromUtf8, utf8 } from "./encoding.js";
import { canonicalBytes } from "./jcs.js";
import type { MemberIdentity } from "./keys.js";
import { KEY_LEN, sha256, sha256Hex, signObject, verifyObject } from "./primitives.js";

/** H2(tag, obj) = SHA-256("strandbox/v2/<tag>\n" || JCS(obj)). */
export const h2 = (tag: string, obj: unknown): Uint8Array => sha256(concat(utf8(`strandbox/v2/${tag}\n`), canonicalBytes(obj)));

/** key-id = "k_" + b32(SHA-256("strandbox/v2/key-id\n" || key)[0:10]). */
export const keyId = (key: Uint8Array): string => `k_${b32(sha256(concat(utf8("strandbox/v2/key-id\n"), key)).slice(0, 10))}`;

const epochId = (desc: Record<string, unknown>): string => `e_${b32(h2("epoch", desc).slice(0, 20))}`;
export const genesisEpochId = (listId: string): string => epochId({ kind: "genesis", list_id: listId });
/** Epoch created by a rotate entry: `entry` is the line hash of the entry. */
export const rotateEpochId = (listId: string, parent: string, entry: string): string =>
  epochId({ entry, kind: "rotate", list_id: listId, parent });
/** Merge epoch: depends only on the sorted parents. */
export const mergeEpochId = (listId: string, parents: string[]): string =>
  epochId({ kind: "merge", list_id: listId, parents: [...parents].sort() });

/** Genesis `prev` of a v2 JSONL file. */
export const genesisPrevV2 = (kind: "log" | "membership", listId: string, deviceId: string): string =>
  sha256Hex(utf8(`strandbox/v2/${kind}\n${listId}\n${deviceId}`));

export interface KeyEnvelope {
  v: 2;
  list_id: string;
  epoch: string;
  kid: string;
  member: string;
  by: string;
  key: string;
  sig: string;
}

/** Wraps an epoch key for a member: age(JCS(envelope signed by the wrapper's identity)). */
export async function wrapEpochKey(
  wrapper: MemberIdentity,
  recipient: { memberId: string; ageRecipient: string },
  listId: string,
  epoch: string,
  key: Uint8Array,
): Promise<Uint8Array> {
  const env = signObject(
    "listkey",
    { v: 2, list_id: listId, epoch, kid: keyId(key), member: recipient.memberId, by: wrapper.memberId, key: b64(key) },
    wrapper.edSeed,
    2,
  );
  const e = new age.Encrypter();
  e.addRecipient(recipient.ageRecipient);
  return e.encrypt(canonicalBytes(env));
}

/** The envelope's signer is not known (yet): the key file may be read again later (FORMAT.md § 8.7). */
export class UnknownWrapperError extends Error {
  constructor() {
    super("unknown list-key envelope signer");
    this.name = "UnknownWrapperError";
  }
}

/** Decrypts and checks everything except the wrapper's membership (returned as `by` for the caller to check). */
export async function unwrapEpochKey(
  me: MemberIdentity,
  data: Uint8Array,
  expect: { listId: string; epoch: string; kid: string },
  resolvePub: (memberId: string) => Uint8Array | null,
): Promise<{ key: Uint8Array; by: string }> {
  const d = new age.Decrypter();
  d.addIdentity(me.ageIdentity);
  const env = JSON.parse(fromUtf8(await d.decrypt(data))) as KeyEnvelope;
  if (env.v !== 2 || env.list_id !== expect.listId || env.epoch !== expect.epoch || env.kid !== expect.kid || env.member !== me.memberId)
    throw new Error("inconsistent list-key envelope");
  if (typeof env.by !== "string") throw new Error("invalid list-key envelope signature");
  const pub = resolvePub(env.by);
  if (!pub) throw new UnknownWrapperError();
  if (!verifyObject("listkey", env as unknown as Record<string, unknown>, pub, 2)) throw new Error("invalid list-key envelope signature");
  const key = fromB64(env.key);
  if (key.length !== KEY_LEN || keyId(key) !== env.kid) throw new Error("list key: key id mismatch");
  return { key, by: env.by };
}
