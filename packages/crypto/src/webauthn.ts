/**
 * Thin browser wrapper to obtain a WebAuthn PRF output. Not tested in CI (needs a browser).
 * Does not import the DOM: reaches navigator through globalThis with minimal typing.
 */
import { PRF_SALT } from "./keys.js";

export class PrfUnavailableError extends Error {
  constructor() {
    super("This passkey or browser does not provide the PRF extension, so it cannot unlock the identity. Use the recovery key instead.");
    this.name = "PrfUnavailableError";
  }
}

interface MinimalCredentials {
  get(opts: unknown): Promise<unknown>;
}

export async function getPrfOutput(
  rpId: string,
  credentialIds: Uint8Array[],
): Promise<{ credentialId: Uint8Array; prfOutput: Uint8Array }> {
  const creds = (globalThis as unknown as { navigator?: { credentials?: MinimalCredentials } }).navigator?.credentials;
  if (!creds) throw new PrfUnavailableError();
  const challenge = new Uint8Array(32);
  globalThis.crypto.getRandomValues(challenge);
  const cred = (await creds.get({
    publicKey: {
      rpId,
      challenge,
      allowCredentials: credentialIds.map((id) => ({ type: "public-key", id })),
      userVerification: "required",
      extensions: { prf: { eval: { first: PRF_SALT } } },
    },
  })) as {
    rawId: ArrayBuffer;
    getClientExtensionResults(): { prf?: { results?: { first?: ArrayBuffer } } };
  } | null;
  const first = cred?.getClientExtensionResults().prf?.results?.first;
  if (!cred || !first) throw new PrfUnavailableError();
  return { credentialId: new Uint8Array(cred.rawId), prfOutput: new Uint8Array(first) };
}
