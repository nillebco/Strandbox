/** Classifies and rewords errors shown to the user. */
import { DriveOfflineError } from "@strandbox/storage-gdrive";
import { GoogleTokenServiceUnavailable } from "./google.js";

// what fetch throws when the request never got a response, per browser: Chrome, Safari, Firefox, React Native
const FETCH_FAILED = /failed to fetch|load failed|networkerror|network request failed/i;

/** The request never reached Google (offline, DNS, CORS): not a bug, and retried later. Other TypeErrors are bugs. */
export const isNetworkError = (e: unknown): boolean =>
  e instanceof DriveOfflineError || e instanceof GoogleTokenServiceUnavailable || (e instanceof TypeError && FETCH_FAILED.test(e.message));

/** The AEAD refused to open the identity: this passkey produced another PRF secret than the one it was sealed with. */
export function passkeyUnlockError(e: unknown): Error {
  if (e instanceof Error && /invalid tag/i.test(e.message))
    return new Error(
      "This passkey did not unlock your identity. Some password managers return a different secret on each device or browser " +
        "for the same passkey. Unlock with your 24-word recovery phrase instead, then add a passkey for this device.",
    );
  return e as Error;
}

/** A sentence for the user. */
export const describeError = (e: unknown): string =>
  isNetworkError(e) ? "Google Drive could not be reached. Check the connection and try again." : ((e as Error)?.message ?? String(e));
