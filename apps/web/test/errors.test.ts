import { DriveOfflineError } from "@strandbox/storage-gdrive";
import { describe, expect, it } from "vitest";
import { isNetworkError, passkeyUnlockError } from "../src/errors.js";

describe("error classification", () => {
  it("treats only fetch failures and offline errors as network errors, not every TypeError", () => {
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true); // Chrome
    expect(isNetworkError(new TypeError("Load failed"))).toBe(true); // Safari / iOS
    expect(isNetworkError(new TypeError("NetworkError when attempting to fetch resource."))).toBe(true); // Firefox
    expect(isNetworkError(new DriveOfflineError())).toBe(true);
    expect(isNetworkError(new TypeError("undefined is not an object (evaluating 'a.b')"))).toBe(false);
    expect(isNetworkError(new Error("Drive API 403"))).toBe(false);
  });

  it("explains a passkey that opens nothing instead of showing the cipher's error", () => {
    expect(passkeyUnlockError(new Error("invalid tag")).message).toMatch(/recovery phrase/);
    const other = new Error("The operation was aborted.");
    expect(passkeyUnlockError(other)).toBe(other);
  });
});
