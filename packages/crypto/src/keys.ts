import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import * as age from "age-encryption";
import { b64, fromB64, fromUtf8, utf8 } from "./encoding.js";
import { deviceIdFromPub, memberIdFromPub } from "./ids.js";
import { canonicalBytes } from "./jcs.js";
import {
  aeadOpen,
  aeadSeal,
  ed25519PublicKey,
  hkdfSha256,
  KEY_LEN,
  randomBytes,
  sha256,
  signObject,
  verifyObject,
  XNONCE_LEN,
} from "./primitives.js";

// ---------------------------------------------------------------- member identity

export interface MemberIdentity {
  /** age X25519 identity, "AGE-SECRET-KEY-1..." (secret). */
  readonly ageIdentity: string;
  readonly ageRecipient: string;
  /** 32-byte Ed25519 seed (secret). */
  readonly edSeed: Uint8Array;
  readonly edPub: Uint8Array;
  readonly memberId: string;
}

export async function identityFromSecrets(ageIdentity: string, edSeed: Uint8Array): Promise<MemberIdentity> {
  if (!ageIdentity.startsWith("AGE-SECRET-KEY-1")) throw new Error("only age X25519 identities are accepted");
  const edPub = ed25519PublicKey(edSeed);
  return {
    ageIdentity,
    ageRecipient: await age.identityToRecipient(ageIdentity),
    edSeed,
    edPub,
    memberId: memberIdFromPub(edPub),
  };
}

export async function generateIdentity(): Promise<MemberIdentity> {
  // Explicit X25519: age-encryption 0.3 can also generate hybrid post-quantum identities,
  // which pyrage 1.4 cannot read.
  return identityFromSecrets(await age.generateX25519Identity(), randomBytes(32));
}

// ---------------------------------------------------------------- device key

export interface DeviceKey {
  readonly seed: Uint8Array;
  readonly pub: Uint8Array;
  readonly deviceId: string;
}
export function deviceFromSeed(seed: Uint8Array): DeviceKey {
  const pub = ed25519PublicKey(seed);
  return { seed, pub, deviceId: deviceIdFromPub(pub) };
}
export const generateDevice = (): DeviceKey => deviceFromSeed(randomBytes(32));

// ---------------------------------------------------------------- recovery key

export const generateRecoveryKey = (): Uint8Array => randomBytes(32);
/** 32 bytes → 24-word English BIP39 phrase (encoding only, no PBKDF2 derivation). */
export const recoveryKeyToPhrase = (k: Uint8Array): string => {
  if (k.length !== 32) throw new Error("recovery key: 32 bytes expected");
  return entropyToMnemonic(k, wordlist);
};
export const recoveryKeyFromPhrase = (phrase: string): Uint8Array => {
  const k = mnemonicToEntropy(phrase.trim().toLowerCase().split(/\s+/).join(" "), wordlist);
  if (k.length !== 32) throw new Error("recovery phrase: 24 words expected");
  return k;
};

// ---------------------------------------------------------------- KEK

/** WebAuthn PRF input (constant, versioned). */
export const PRF_SALT: Uint8Array = sha256(utf8("strandbox/v1/identity"));
export const kekFromPrf = (prfOutput: Uint8Array): Uint8Array => {
  if (prfOutput.length < 32) throw new Error("PRF output too short");
  return hkdfSha256(prfOutput, "strandbox/v1/kek");
};
export const kekFromRecovery = (recoveryKey: Uint8Array): Uint8Array => hkdfSha256(recoveryKey, "strandbox/v1/recovery-kek");

// ---------------------------------------------------------------- identity.enc

export interface KnownList {
  provider: string;
  account_id: string;
  folder: string;
  list_id: string;
}
export interface IdentityBundle {
  v: 1;
  age_identity: string;
  ed25519_seed: string;
  lists: KnownList[];
}
export interface IdentityWrap {
  kind: "prf" | "recovery";
  credential_id?: string;
  nonce: string;
  ct: string;
}
export interface IdentityFile {
  v: 1;
  nonce: string;
  ct: string;
  wraps: IdentityWrap[];
}

const wrapAad = (kind: string, credentialId?: string) => utf8(`strandbox/v1/identity-wrap\n${kind}\n${credentialId ?? ""}`);
const BODY_AAD = utf8("strandbox/v1/identity");

export interface PrfCredential {
  credentialId: string;
  prfOutput: Uint8Array;
}

export function bundleOf(id: MemberIdentity, lists: KnownList[] = []): IdentityBundle {
  return { v: 1, age_identity: id.ageIdentity, ed25519_seed: b64(id.edSeed), lists };
}

/** Encrypts the bundle with a random DEK, wrapped by each KEK (passkeys + recovery). */
export function sealIdentity(bundle: IdentityBundle, prfs: PrfCredential[], recoveryKey: Uint8Array): IdentityFile {
  const dek = randomBytes(KEY_LEN);
  const nonce = randomBytes(XNONCE_LEN);
  const wraps: IdentityWrap[] = [];
  for (const p of prfs) {
    const n = randomBytes(XNONCE_LEN);
    wraps.push({
      kind: "prf",
      credential_id: p.credentialId,
      nonce: b64(n),
      ct: b64(aeadSeal(kekFromPrf(p.prfOutput), n, dek, wrapAad("prf", p.credentialId))),
    });
  }
  const rn = randomBytes(XNONCE_LEN);
  wraps.push({ kind: "recovery", nonce: b64(rn), ct: b64(aeadSeal(kekFromRecovery(recoveryKey), rn, dek, wrapAad("recovery"))) });
  return { v: 1, nonce: b64(nonce), ct: b64(aeadSeal(dek, nonce, canonicalBytes(bundle), BODY_AAD)), wraps };
}

/** Opens the bundle with its DEK (from unsealIdentityWith*). Throws if `dek` does not open this file. */
export function openIdentityWithDek(file: IdentityFile, dek: Uint8Array): IdentityBundle {
  const pt = aeadOpen(dek, fromB64(file.nonce), fromB64(file.ct), BODY_AAD);
  const b = JSON.parse(fromUtf8(pt)) as IdentityBundle;
  if (b.v !== 1) throw new Error("identity bundle: unknown version");
  return b;
}

/**
 * An opened identity file: the bundle and the DEK that encrypts it. The DEK is secret: keep it in memory only, to add
 * or replace a passkey wrap (`addPrfWrap`) without re-encrypting the bundle.
 */
export interface UnsealedIdentity {
  bundle: IdentityBundle;
  dek: Uint8Array;
}

export function unsealIdentityWithPrf(file: IdentityFile, credentialId: string, prfOutput: Uint8Array): UnsealedIdentity {
  if (file.v !== 1) throw new Error("identity.enc: unknown version");
  const w = file.wraps.find((x) => x.kind === "prf" && x.credential_id === credentialId);
  if (!w) throw new Error("no wrap for this passkey");
  const dek = aeadOpen(kekFromPrf(prfOutput), fromB64(w.nonce), fromB64(w.ct), wrapAad("prf", credentialId));
  return { bundle: openIdentityWithDek(file, dek), dek };
}

export function unsealIdentityWithRecovery(file: IdentityFile, recoveryKey: Uint8Array): UnsealedIdentity {
  if (file.v !== 1) throw new Error("identity.enc: unknown version");
  const w = file.wraps.find((x) => x.kind === "recovery");
  if (!w) throw new Error("no recovery wrap");
  const dek = aeadOpen(kekFromRecovery(recoveryKey), fromB64(w.nonce), fromB64(w.ct), wrapAad("recovery"));
  return { bundle: openIdentityWithDek(file, dek), dek };
}

export const openIdentityWithPrf = (file: IdentityFile, credentialId: string, prfOutput: Uint8Array): IdentityBundle =>
  unsealIdentityWithPrf(file, credentialId, prfOutput).bundle;

export const openIdentityWithRecovery = (file: IdentityFile, recoveryKey: Uint8Array): IdentityBundle =>
  unsealIdentityWithRecovery(file, recoveryKey).bundle;

/**
 * Returns a copy of the file with a passkey wrap of `dek` for `prf.credentialId`. The bundle (`nonce`, `ct`) and the
 * other wraps are kept as they are. A wrap of the same credential is replaced in place: some passkey providers return
 * a different PRF output for the same credential on each client. Throws if `dek` does not open this file.
 */
export function addPrfWrap(file: IdentityFile, dek: Uint8Array, prf: PrfCredential): IdentityFile {
  if (file.v !== 1) throw new Error("identity.enc: unknown version");
  if (!prf.credentialId) throw new Error("a passkey wrap needs a credential id");
  try {
    openIdentityWithDek(file, dek);
  } catch {
    throw new Error("this key does not open this identity file");
  }
  const n = randomBytes(XNONCE_LEN);
  const w: IdentityWrap = {
    kind: "prf",
    credential_id: prf.credentialId,
    nonce: b64(n),
    ct: b64(aeadSeal(kekFromPrf(prf.prfOutput), n, dek, wrapAad("prf", prf.credentialId))),
  };
  const wraps = file.wraps.map((x) => ({ ...x }));
  const same = wraps.findIndex((x) => x.kind === "prf" && x.credential_id === prf.credentialId);
  if (same >= 0) wraps[same] = w;
  else {
    // passkeys first, then the recovery wrap, as sealIdentity writes them
    const rec = wraps.findIndex((x) => x.kind !== "prf");
    wraps.splice(rec < 0 ? wraps.length : rec, 0, w);
  }
  return { ...file, wraps };
}

/** Returns a copy of the file without the passkey wrap of `credentialId`. The recovery wrap cannot be removed. */
export function removeWrap(file: IdentityFile, credentialId: string): IdentityFile {
  if (file.v !== 1) throw new Error("identity.enc: unknown version");
  if (!file.wraps.some((x) => x.kind === "prf" && x.credential_id === credentialId)) throw new Error("no wrap for this passkey");
  const wraps = file.wraps.filter((x) => !(x.kind === "prf" && x.credential_id === credentialId)).map((x) => ({ ...x }));
  if (!wraps.length) throw new Error("cannot remove the last way to unlock this identity");
  return { ...file, wraps };
}

export const identityFromBundle = (b: IdentityBundle): Promise<MemberIdentity> =>
  identityFromSecrets(b.age_identity, fromB64(b.ed25519_seed));

// ---------------------------------------------------------------- list key (per epoch)

export const generateListKey = (): Uint8Array => randomBytes(KEY_LEN);

export interface ListKeyEnvelope {
  v: 1;
  list_id: string;
  epoch: number;
  member: string;
  by: string;
  key: string;
  sig: string;
}

/** Wraps the list key for a member: age(JCS(envelope signed by the wrapper's identity)). */
export async function wrapListKey(
  wrapper: MemberIdentity,
  recipient: { memberId: string; ageRecipient: string },
  listId: string,
  epoch: number,
  key: Uint8Array,
): Promise<Uint8Array> {
  const env = signObject(
    "listkey",
    { v: 1, list_id: listId, epoch, member: recipient.memberId, by: wrapper.memberId, key: b64(key) },
    wrapper.edSeed,
  );
  const e = new age.Encrypter();
  e.addRecipient(recipient.ageRecipient);
  return e.encrypt(canonicalBytes(env));
}

/**
 * Unwraps and verifies a list key. `resolvePub` returns the wrapper's Ed25519 public key
 * (or null if the wrapper is not an active member).
 */
export async function unwrapListKey(
  me: MemberIdentity,
  data: Uint8Array,
  expect: { listId: string; epoch: number },
  resolvePub: (memberId: string) => Uint8Array | null,
): Promise<{ key: Uint8Array; by: string }> {
  const d = new age.Decrypter();
  d.addIdentity(me.ageIdentity);
  const env = JSON.parse(fromUtf8(await d.decrypt(data))) as ListKeyEnvelope;
  if (env.v !== 1 || env.list_id !== expect.listId || env.epoch !== expect.epoch || env.member !== me.memberId)
    throw new Error("inconsistent list-key envelope");
  const pub = resolvePub(env.by);
  if (!pub || !verifyObject("listkey", env as unknown as Record<string, unknown>, pub))
    throw new Error("invalid list-key envelope signature");
  const key = fromB64(env.key);
  if (key.length !== KEY_LEN) throw new Error("list key: invalid length");
  return { key, by: env.by };
}

// ---------------------------------------------------------------- empreinte

/** Fingerprint: 6 BIP39 words = first 66 bits of SHA-256("strandbox/v1/fingerprint\n" + ed25519_pub (b64) + "\n" + age_recipient). */
export function fingerprint(edPub: Uint8Array, ageRecipient: string): string[] {
  const h = sha256(utf8(`strandbox/v1/fingerprint\n${b64(edPub)}\n${ageRecipient}`));
  let bits = 0n;
  for (const b of h.slice(0, 9)) bits = (bits << 8n) | BigInt(b);
  bits >>= 6n; // 72 → 66 bits
  const words: string[] = [];
  for (let i = 5; i >= 0; i--) words.push(wordlist[Number((bits >> BigInt(11 * i)) & 2047n)] as string);
  return words;
}
