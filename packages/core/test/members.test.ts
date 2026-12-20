import { generateDevice, identityFromSecrets } from "@strandbox/crypto";
import { describe, expect, it } from "vitest";
import { buildMemberDoc, deviceEntry, digestAccount, validateMemberDoc } from "../src/members.js";

// Test material only: a throwaway X25519 identity whose recipient happens to start with "age1pq".
const PQ_LOOKALIKE = "AGE-SECRET-KEY-1ANSNUKMHFU2DJ09CXEMHWYKQ25FGWKUSJ7J4YNA0Q323M9WWQS0S505ME5";
const ACCOUNT = [{ provider: "synced", account_id: "a", email: "a@example.org" }];

async function doc() {
  const id = await identityFromSecrets(
    PQ_LOOKALIKE,
    Uint8Array.from({ length: 32 }, (_, i) => i),
  );
  return { id, doc: buildMemberDoc(id, ACCOUNT, [deviceEntry(generateDevice(), "2026-01-01T00:00:00Z")], 1) };
}

describe("member document validation", () => {
  it("accepts an X25519 recipient starting with age1pq", async () => {
    const { id, doc: d } = await doc();
    expect(id.ageRecipient.startsWith("age1pq")).toBe(true);
    expect(validateMemberDoc(d, id.memberId).age_recipient).toBe(id.ageRecipient);
  });

  it("refuses other recipient kinds", async () => {
    const { id, doc: d } = await doc();
    const bad = [`age1pq1${"q".repeat(60)}`, `age1${"q".repeat(57)}`, `age1${"b".repeat(58)}`, `AGE1${"Q".repeat(58)}`, "ssh-ed25519 AAAA"];
    for (const r of bad) expect(() => validateMemberDoc({ ...d, age_recipient: r }, id.memberId)).toThrow("invalid age_recipient");
  });

  it("version 2 documents carry a digest, never an email", async () => {
    const { id } = await doc();
    const v2 = buildMemberDoc(id, [digestAccount("list", ACCOUNT[0] as (typeof ACCOUNT)[0])], []);
    expect(validateMemberDoc(v2, id.memberId).v).toBe(2);
    expect(JSON.stringify(v2)).not.toMatch(/@example/);
    expect(() => validateMemberDoc(buildMemberDoc(id, ACCOUNT, []), id.memberId)).toThrow("invalid account");
    expect(() => validateMemberDoc(buildMemberDoc(id, [], [], 3 as 2), id.memberId)).toThrow("unknown version");
  });
});
