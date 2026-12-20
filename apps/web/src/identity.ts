/**
 * Identity on this device: passkey (WebAuthn PRF) or recovery phrase → identity.enc → member identity; plus the
 * device key, kept in IndexedDB encrypted under a key derived from the identity (never in clear at rest).
 * Only primitives of @strandbox/crypto are used; nothing secret is logged.
 */
import {
  addPrfWrap,
  aeadOpen,
  aeadSeal,
  b64,
  bundleOf,
  type DeviceKey,
  deviceFromSeed,
  fromB64,
  generateDevice,
  generateIdentity,
  generateRecoveryKey,
  hkdfSha256,
  type IdentityFile,
  identityFromBundle,
  type MemberIdentity,
  openIdentityWithDek,
  PRF_SALT,
  type PrfCredential,
  randomBytes,
  recoveryKeyFromPhrase,
  recoveryKeyToPhrase,
  removeWrap,
  sealIdentity,
  unsealIdentityWithPrf,
  unsealIdentityWithRecovery,
  utf8,
  XNONCE_LEN,
} from "@strandbox/crypto";
import { getPrfOutput, PrfUnavailableError } from "@strandbox/crypto/webauthn";
import { passkeyUnlockError } from "./errors.js";
import { kv } from "./idb.js";
import { RememberedDevice } from "./remember.js";

export { PrfUnavailableError };

interface StoredIdentity {
  file: IdentityFile;
  memberId: string;
}
interface StoredDevice {
  nonce: string;
  ct: string;
}

export interface Unlocked {
  identity: MemberIdentity;
  device: DeviceKey;
  /** The key of identity.enc, in memory only while unlocked: adds or replaces passkey wraps. Never persisted. */
  dek: Uint8Array;
}

/**
 * A passkey answered but its PRF output does not open its wrap (some providers give another output per client).
 * Carries that attempt, in memory only, so the passkey can be re-registered for this device after a recovery unlock.
 */
export class PasskeyMismatchError extends Error {
  declare readonly attempt: PrfCredential;
  constructor(message: string, attempt: PrfCredential) {
    super(message);
    this.name = "PasskeyMismatchError";
    // not enumerable: never serialized with the error
    Object.defineProperty(this, "attempt", { value: attempt, enumerable: false });
  }
}

const ab = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

export const loadIdentityFile = async (): Promise<StoredIdentity | undefined> => kv.get<StoredIdentity>("identity");
export async function saveIdentityFile(file: IdentityFile, memberId: string): Promise<void> {
  await kv.put("identity", { file, memberId } satisfies StoredIdentity);
}
export const passkeyCredentialIds = (file: IdentityFile): string[] =>
  file.wraps.filter((w) => w.kind === "prf" && w.credential_id).map((w) => w.credential_id as string);

/** Creates a passkey with the PRF extension and returns its id and PRF output. Throws PrfUnavailableError without PRF. */
export async function createPasskey(rpId: string, label: string): Promise<{ credentialId: string; prfOutput: Uint8Array }> {
  if (!globalThis.PublicKeyCredential) throw new PrfUnavailableError();
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { id: rpId, name: "Strandbox" },
      user: { id: ab(randomBytes(16)), name: label, displayName: label },
      challenge: ab(randomBytes(32)),
      pubKeyCredParams: [
        { type: "public-key", alg: -8 },
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      extensions: { prf: { eval: { first: ab(PRF_SALT) } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new PrfUnavailableError();
  const ext = cred.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };
  if (!ext.prf?.enabled && !ext.prf?.results?.first) throw new PrfUnavailableError();
  const rawId = new Uint8Array(cred.rawId);
  if (ext.prf.results?.first) return { credentialId: b64(rawId), prfOutput: new Uint8Array(ext.prf.results.first) };
  // some authenticators only evaluate the PRF on an assertion
  const r = await getPrfOutput(rpId, [rawId]);
  return { credentialId: b64(r.credentialId), prfOutput: r.prfOutput };
}

const deviceWrapKey = (id: MemberIdentity) => hkdfSha256(id.edSeed, "strandbox/web/v1/device-key-wrap");
const deviceAad = (id: MemberIdentity) => utf8(`strandbox/web/v1/device\n${id.memberId}`);

async function saveDevice(id: MemberIdentity, device: DeviceKey): Promise<void> {
  const nonce = randomBytes(XNONCE_LEN);
  await kv.put(`device/${id.memberId}`, {
    nonce: b64(nonce),
    ct: b64(aeadSeal(deviceWrapKey(id), nonce, device.seed, deviceAad(id))),
  } satisfies StoredDevice);
}

/** Loads this device's key for the identity, or creates one (a new device for that member). */
async function deviceFor(id: MemberIdentity): Promise<DeviceKey> {
  const s = await kv.get<StoredDevice>(`device/${id.memberId}`);
  if (s) return deviceFromSeed(aeadOpen(deviceWrapKey(id), fromB64(s.nonce), fromB64(s.ct), deviceAad(id)));
  const d = generateDevice();
  await saveDevice(id, d);
  return d;
}

export interface Created extends Unlocked {
  /** 24 words, shown once. */
  recoveryPhrase: string;
  file: IdentityFile;
  withPasskey: boolean;
}

/** New identity, device key and recovery key; sealed by the passkey (if `withPasskey`) and the recovery key. */
export async function createIdentity(rpId: string, withPasskey: boolean): Promise<Created> {
  const identity = await generateIdentity();
  const prfs = withPasskey ? [await createPasskey(rpId, `Strandbox ${identity.memberId.slice(0, 6)}`)] : [];
  const recovery = generateRecoveryKey();
  const file = sealIdentity(bundleOf(identity), prfs, recovery);
  const { dek } = unsealIdentityWithRecovery(file, recovery);
  await saveIdentityFile(file, identity.memberId);
  const device = generateDevice();
  await saveDevice(identity, device);
  return { identity, device, dek, recoveryPhrase: recoveryKeyToPhrase(recovery), file, withPasskey };
}

export async function unlockWithPasskey(rpId: string, file: IdentityFile): Promise<Unlocked> {
  const ids = passkeyCredentialIds(file);
  if (!ids.length) throw new Error("This identity has no passkey: use the recovery phrase.");
  const r = await getPrfOutput(rpId, ids.map(fromB64));
  const attempt = { credentialId: b64(r.credentialId), prfOutput: r.prfOutput };
  let opened: ReturnType<typeof unsealIdentityWithPrf>;
  try {
    opened = unsealIdentityWithPrf(file, attempt.credentialId, attempt.prfOutput);
  } catch (e) {
    const err = passkeyUnlockError(e);
    throw err === e ? err : new PasskeyMismatchError(err.message, attempt);
  }
  const identity = await identityFromBundle(opened.bundle);
  return { identity, device: await deviceFor(identity), dek: opened.dek };
}

export async function unlockWithRecovery(file: IdentityFile, phrase: string): Promise<Unlocked> {
  let key: Uint8Array;
  try {
    key = recoveryKeyFromPhrase(phrase);
  } catch {
    throw new Error("This is not a valid 24-word recovery phrase.");
  }
  let identity: MemberIdentity;
  let dek: Uint8Array;
  try {
    const opened = unsealIdentityWithRecovery(file, key);
    dek = opened.dek;
    identity = await identityFromBundle(opened.bundle);
  } catch {
    throw new Error("This recovery phrase does not unlock this identity.");
  }
  return { identity, device: await deviceFor(identity), dek };
}

/** "Remember this device" for the identity stored here (proposal 0005). */
export const remembered = new RememberedDevice(kv);

/**
 * Silent unlock on a remembered device: opens the identity.enc stored here with the remembered DEK. Null when there is
 * no record, it expired, or it does not open the stored file (the record is then removed).
 */
export async function unlockRemembered(): Promise<{ unlocked: Unlocked; file: IdentityFile } | null> {
  const r = await remembered.open();
  if (!r) return null;
  const stored = await loadIdentityFile();
  try {
    if (!stored) throw new Error("no identity");
    const identity = await identityFromBundle(openIdentityWithDek(stored.file, r.dek));
    if (identity.memberId !== r.memberId) throw new Error("another identity");
    return { unlocked: { identity, device: await deviceFor(identity), dek: r.dek }, file: stored.file };
  } catch {
    await remembered.clear();
    return null;
  }
}

/** Creates a passkey on this device and adds its wrap to the identity file (saved locally). */
export async function addPasskey(rpId: string, file: IdentityFile, u: Unlocked): Promise<{ file: IdentityFile; credentialId: string }> {
  const p = await createPasskey(rpId, `Strandbox ${u.identity.memberId.slice(0, 6)}`);
  const next = addPrfWrap(file, u.dek, p);
  await saveIdentityFile(next, u.identity.memberId);
  return { file: next, credentialId: p.credentialId };
}

/** Replaces the wrap of a passkey with the PRF output it gave on this device (saved locally). */
export async function reRegisterPasskey(file: IdentityFile, u: Unlocked, attempt: PrfCredential): Promise<IdentityFile> {
  const next = addPrfWrap(file, u.dek, attempt);
  await saveIdentityFile(next, u.identity.memberId);
  return next;
}

/** Removes the wrap of a passkey; the recovery wrap always stays (saved locally). */
export async function removePasskey(file: IdentityFile, u: Unlocked, credentialId: string): Promise<IdentityFile> {
  const next = removeWrap(file, credentialId);
  await saveIdentityFile(next, u.identity.memberId);
  return next;
}

/** Forgets the identity on this device (the encrypted file can be restored from Google Drive or an exported copy). */
export async function forgetIdentity(): Promise<void> {
  await remembered.clear();
  await kv.del("identity");
}
