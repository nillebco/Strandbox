/**
 * Identity on this device: passkey (WebAuthn PRF) or recovery phrase → identity.enc → member identity; plus the
 * device key, kept in IndexedDB encrypted under a key derived from the identity (never in clear at rest).
 * Only primitives of @strandbox/crypto are used; nothing secret is logged.
 */
import {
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
  openIdentityWithPrf,
  openIdentityWithRecovery,
  PRF_SALT,
  randomBytes,
  recoveryKeyFromPhrase,
  recoveryKeyToPhrase,
  sealIdentity,
  utf8,
  XNONCE_LEN,
} from "@strandbox/crypto";
import { getPrfOutput, PrfUnavailableError } from "@strandbox/crypto/webauthn";
import { passkeyUnlockError } from "./errors.js";
import { kv } from "./idb.js";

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
}

const ab = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

export const loadIdentityFile = async (): Promise<StoredIdentity | undefined> => kv.get<StoredIdentity>("identity");
export async function saveIdentityFile(file: IdentityFile, memberId: string): Promise<void> {
  await kv.put("identity", { file, memberId } satisfies StoredIdentity);
}
export const passkeyCredentialIds = (file: IdentityFile): string[] =>
  file.wraps.filter((w) => w.kind === "prf" && w.credential_id).map((w) => w.credential_id as string);

/** Creates a passkey with the PRF extension and returns its id and PRF output. Throws PrfUnavailableError without PRF. */
async function createPasskey(rpId: string, label: string): Promise<{ credentialId: string; prfOutput: Uint8Array }> {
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
  await saveIdentityFile(file, identity.memberId);
  const device = generateDevice();
  await saveDevice(identity, device);
  return { identity, device, recoveryPhrase: recoveryKeyToPhrase(recovery), file, withPasskey };
}

export async function unlockWithPasskey(rpId: string, file: IdentityFile): Promise<Unlocked> {
  const ids = passkeyCredentialIds(file);
  if (!ids.length) throw new Error("This identity has no passkey: use the recovery phrase.");
  const r = await getPrfOutput(rpId, ids.map(fromB64));
  let bundle: ReturnType<typeof openIdentityWithPrf>;
  try {
    bundle = openIdentityWithPrf(file, b64(r.credentialId), r.prfOutput);
  } catch (e) {
    throw passkeyUnlockError(e);
  }
  const identity = await identityFromBundle(bundle);
  return { identity, device: await deviceFor(identity) };
}

export async function unlockWithRecovery(file: IdentityFile, phrase: string): Promise<Unlocked> {
  let key: Uint8Array;
  try {
    key = recoveryKeyFromPhrase(phrase);
  } catch {
    throw new Error("This is not a valid 24-word recovery phrase.");
  }
  let identity: MemberIdentity;
  try {
    identity = await identityFromBundle(openIdentityWithRecovery(file, key));
  } catch {
    throw new Error("This recovery phrase does not unlock this identity.");
  }
  return { identity, device: await deviceFor(identity) };
}

/** Forgets the identity on this device (the encrypted file can be restored from Google Drive or an exported copy). */
export async function forgetIdentity(): Promise<void> {
  await kv.del("identity");
}
