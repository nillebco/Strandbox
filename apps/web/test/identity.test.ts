import { describe, expect, it } from "vitest";
import { PasskeyMismatchError } from "../src/identity.js";

describe("passkey mismatch", () => {
  it("keeps the failed attempt for a re-registration offer, but never serializes it", () => {
    const attempt = { credentialId: "cred-A", prfOutput: new Uint8Array(32).fill(7) };
    const e = new PasskeyMismatchError("This passkey did not unlock your identity.", attempt);
    expect(e.attempt).toBe(attempt);
    expect(Object.keys(e)).not.toContain("attempt");
    expect(JSON.stringify(e)).not.toContain("cred-A");
    expect(String(e)).not.toContain("cred-A");
  });
});
