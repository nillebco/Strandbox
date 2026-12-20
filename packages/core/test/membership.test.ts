import { describe, expect, it } from "vitest";
import { computeMembership, type MembershipEntry } from "../src/index.js";

const base = { v: 1 as const, seq: 1, prev: "", ts: "", sig: "" };
const admit = (by: string, member: string, epoch = 1): MembershipEntry => ({ ...base, epoch, by, op: "admit", member });
const remove = (by: string, member: string, epoch: number, new_epoch: number): MembershipEntry => ({
  ...base,
  epoch,
  by,
  op: "remove",
  member,
  new_epoch,
});

describe("membership state", () => {
  it("transitive admissions from the creator", () => {
    const s = computeMembership("A", [admit("B", "C"), admit("A", "B"), admit("X", "Y")]);
    expect([...s.active].sort()).toEqual(["A", "B", "C"]);
    expect(s.currentEpoch).toBe(1);
  });
  it("concurrent cross-removals: both apply", () => {
    const s = computeMembership("A", [admit("A", "B"), admit("A", "C"), remove("A", "B", 1, 2), remove("B", "A", 1, 2)]);
    expect([...s.active]).toEqual(["C"]);
    expect(s.removedAt.get("A")).toBe(2);
    expect(s.removedAt.get("B")).toBe(2);
  });
  it("an admission made by a member after their removal is ignored", () => {
    const s = computeMembership("A", [admit("A", "B"), remove("A", "B", 1, 2), admit("B", "Z", 2)]);
    expect(s.admitted.has("Z")).toBe(false);
    expect(s.currentEpoch).toBe(2);
  });
});
