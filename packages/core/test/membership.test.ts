import { emailDigest, genesisEpochId, mergeEpochId, rotateEpochId, sha256Hex, utf8 } from "@strandbox/crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeMembership,
  type EntryMeta,
  type Heads,
  inviteDigest,
  type MembershipEntry,
  type MembershipOp,
  type MembershipState,
  NOT_OWNER,
  OWNER_CANNOT_LEAVE,
} from "../src/index.js";

const L = "list";
const G = genesisEpochId(L);
const H = "0".repeat(64);

/** Builds unsigned entries (computeMembership works on chain-valid entries; signatures are checked before). */
class World {
  metas: EntryMeta[] = [];
  private seq = new Map<string, number>();
  /** `device` defaults to the member's first device; pass "2" for a second device of the same member. */
  add(by: string, op: MembershipOp, epoch = G, dev = ""): EntryMeta {
    const device = `d_${by.toLowerCase()}${dev}`;
    const seq = (this.seq.get(device) ?? 0) + 1;
    this.seq.set(device, seq);
    const m: EntryMeta = {
      entry: { v: 2, seq, prev: H, ts: "", epoch, by, sig: "", ...op } as MembershipEntry,
      device,
      hash: sha256Hex(utf8(`${device}:${seq}`)),
    };
    this.metas.push(m);
    return m;
  }
  /** Heads of a member's membership files as seen now. */
  seen(member: string, except = ""): Heads {
    const h: Heads = {};
    for (const m of this.metas)
      if (m.entry.by === member && m.device !== except) h[m.device] = [Math.max(h[m.device]?.[0] ?? 0, m.entry.seq), H];
    return h;
  }
  remove(by: string, member: string, gen = 0, seen = this.seen(member)) {
    return this.add(by, { op: "remove", gen, member, seen });
  }
  rotate(by: string, parent = G, gen = 0, cutoff: Record<string, Heads> = {}, dev = "") {
    const meta = this.add(by, { op: "rotate", gen, cutoff }, parent, dev);
    return { meta, id: rotateEpochId(L, parent, meta.hash) };
  }
  state(metas = this.metas): MembershipState {
    return computeMembership(L, "A", metas);
  }
}
const members = (s: MembershipState) => [...s.members].sort();
const reasons = (s: MembershipState) => s.rejected.map((r) => `${r.meta.entry.by}:${r.meta.entry.op}:${r.reason}`);
const summary = (s: MembershipState) =>
  JSON.stringify({
    heads: s.heads,
    current: s.current,
    owners: s.owners,
    members: members(s),
    gone: [...s.gone].sort(),
    nodes: [...s.nodes.values()].map((n) => [n.id, [...n.excluded].sort()]).sort(),
    rejected: reasons(s),
    upgraded: s.upgraded,
    invites: s.invites.map((i) => `${i.by}:${inviteDigest(L, i)}`),
  });
function family(): World {
  const w = new World();
  for (const m of ["B", "C", "D"]) w.add("A", { op: "admit", member: m });
  return w;
}

describe("v2 membership state — owner role", () => {
  it("any member admits; the creator is the owner", () => {
    const w = new World();
    w.add("B", { op: "admit", member: "C" });
    w.add("A", { op: "admit", member: "B" });
    w.add("X", { op: "admit", member: "Y" });
    const s = w.state();
    expect(members(s)).toEqual(["A", "B", "C"]);
    expect(s.owner).toBe("A");
  });

  it("the owner removes without rotation: member gone, same epoch, nothing excluded", () => {
    const w = family();
    w.remove("A", "B");
    const s = w.state();
    expect(members(s)).toEqual(["A", "C", "D"]);
    expect([...s.gone]).toEqual(["B"]);
    expect(s.current).toBe(G);
    expect(s.rejected).toEqual([]);
    // no re-admission
    w.add("C", { op: "admit", member: "B" });
    expect(members(w.state())).toEqual(["A", "C", "D"]);
  });

  it("remove, rotate and transfer signed by a non-owner are ignored and reported", () => {
    const w = family();
    w.remove("B", "C");
    w.rotate("B");
    w.add("C", { op: "transfer", gen: 0, member: "D", seen: {} });
    w.remove("B", "A", 1); // claims a generation that does not exist
    w.remove("A", "A"); // the owner cannot remove itself
    const s = w.state();
    expect(members(s)).toEqual(["A", "B", "C", "D"]);
    expect(s.owner).toBe("A");
    expect(s.heads).toEqual([G]);
    expect(reasons(s)).toEqual([
      `A:remove:${NOT_OWNER}`,
      `B:remove:${NOT_OWNER}`,
      `B:rotate:${NOT_OWNER}`,
      `B:remove:${NOT_OWNER}`,
      `C:transfer:${NOT_OWNER}`,
    ]);
  });

  it("entries of a gone member count only if the owner had seen them", () => {
    const w = family();
    w.add("B", { op: "admit", member: "E" }); // seen by the owner before the removal
    w.remove("A", "B");
    w.add("B", { op: "admit", member: "P" }); // written afterwards: does not count
    w.add("B", { op: "merge", parents: [G, `e_${"a".repeat(32)}`].sort() });
    const s = w.state();
    expect(members(s)).toEqual(["A", "C", "D", "E"]);
    expect(s.admitted.has("P")).toBe(false);
  });

  it("leave: any member but the owner; later entries of the leaver do not count", () => {
    const w = family();
    w.add("B", { op: "leave", seen: {} });
    w.add("B", { op: "admit", member: "P" });
    w.add("A", { op: "leave", seen: {} });
    const s = w.state();
    expect(members(s)).toEqual(["A", "C", "D"]);
    expect(reasons(s)).toEqual([`A:leave:${OWNER_CANNOT_LEAVE}`]);
  });

  it("ownership transfer: the new owner removes; the old owner's later owner-only entries are ignored", () => {
    const w = family();
    w.remove("A", "D"); // before the transfer: valid
    w.add("A", { op: "transfer", gen: 0, member: "B", seen: {} });
    w.remove("A", "C"); // after the transfer, same device: ignored
    w.rotate("A", G, 0, {}, "2"); // another device of the old owner, not in `seen`: ignored
    w.remove("A", "C", 1); // pretending to be generation 1
    w.remove("B", "A", 1); // the new owner can remove the old one
    const s = w.state();
    expect(s.owners).toEqual(["A", "B"]);
    expect(members(s)).toEqual(["B", "C"]);
    expect(reasons(s)).toEqual([`A:remove:${NOT_OWNER}`, `A:remove:${NOT_OWNER}`, `A:rotate:${NOT_OWNER}`]);
    // the old owner may now leave... it is already gone; a former owner that was not removed can
    const w2 = family();
    w2.add("A", { op: "transfer", gen: 0, member: "B", seen: {} });
    w2.add("A", { op: "leave", seen: {} });
    expect(members(w2.state())).toEqual(["B", "C", "D"]);
    expect(w2.state().rejected).toEqual([]);
  });

  it("a transfer to a non-member or a removed member has no effect; two concurrent transfers: lowest hash", () => {
    const w = family();
    w.remove("A", "D");
    w.add("A", { op: "transfer", gen: 0, member: "D", seen: {} });
    w.add("A", { op: "transfer", gen: 0, member: "Z", seen: {} });
    expect(w.state().owner).toBe("A");
    const w2 = family();
    const t1 = w2.add("A", { op: "transfer", gen: 0, member: "B", seen: {} });
    const t2 = w2.add("A", { op: "transfer", gen: 0, member: "C", seen: {} }, G, "2");
    const s = w2.state();
    expect(s.owner).toBe(t1.hash < t2.hash ? "B" : "C");
    expect(s.rejected).toHaveLength(1);
  });

  it("rotation creates a content-addressed epoch and excludes the members gone at that time", () => {
    const w = family();
    w.remove("A", "B");
    const r = w.rotate("A", G, 0, { B: { d_b: [4, H] } });
    const s = w.state();
    expect(s.current).toBe(r.id);
    expect([...(s.nodes.get(r.id)?.excluded ?? [])]).toEqual(["B"]);
    expect(s.rotations).toHaveLength(1);
  });

  it("two devices of the owner rotate concurrently: sibling epochs, then one merge epoch whoever declares it", () => {
    const w = family();
    w.remove("A", "D");
    const r1 = w.rotate("A", G, 0, { D: {} });
    const r2 = w.rotate("A", G, 0, {}, "2"); // the second device had not seen the removal
    let s = w.state();
    expect(s.heads).toEqual([r1.id, r2.id].sort());
    expect(s.current).toBeNull();
    const m = mergeEpochId(L, [r1.id, r2.id]);
    w.add("A", { op: "merge", parents: [r1.id, r2.id].sort() }, m);
    w.add("A", { op: "merge", parents: [r1.id, r2.id].sort() }, m, "2");
    w.add("C", { op: "merge", parents: [r1.id, r2.id].sort() }, m);
    w.add("D", { op: "merge", parents: [r1.id, r2.id].sort() }, m); // gone: its entry does not count (and changes nothing)
    s = w.state();
    expect(s.heads).toEqual([m]);
    expect([...(s.nodes.get(m)?.excluded ?? [])]).toEqual(["D"]);
    expect(members(s)).toEqual(["A", "B", "C"]);
    // merges of different head sets converge with one more merge
    const r3 = w.rotate("A", G, 0, {}, "3");
    s = w.state();
    expect(s.heads).toEqual([m, r3.id].sort());
    w.add("B", { op: "merge", parents: s.heads }, mergeEpochId(L, s.heads));
    expect(w.state().heads).toHaveLength(1);
  });

  it("property: the state does not depend on the order entries are read in", async () => {
    const names = ["A", "B", "C", "D", "E"];
    const step = fc.record({
      by: fc.nat(4),
      target: fc.nat(4),
      kind: fc.constantFrom("admit", "remove", "rotate", "transfer", "leave", "merge", "forged", "upgrade", "invite"),
      at: fc.nat(9),
      dev: fc.constantFrom("", "2"),
      lag: fc.boolean(),
    });
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 16 }), fc.array(fc.nat(1000), { minLength: 16, maxLength: 16 }), (steps, keys) => {
        const w = new World();
        for (const m of ["B", "C"]) w.add("A", { op: "admit", member: m });
        for (const st of steps) {
          const s = w.state();
          const by =
            st.kind === "forged" || st.kind === "invite"
              ? (names[st.by] as string)
              : st.kind === "admit" || st.kind === "leave" || st.kind === "merge"
                ? (names[st.by] as string)
                : s.owner;
          const target = names[st.target] as string;
          const gen = st.kind === "forged" ? st.at % 3 : s.owners.length - 1;
          const ids = [...s.nodes.keys()];
          const parent = ids[st.at % ids.length] as string;
          if (st.kind === "admit") w.add(by, { op: "admit", member: target }, G, st.dev);
          else if (st.kind === "invite")
            w.add(
              by,
              st.lag
                ? { op: "invite", provider: "p", email: `${target}@x` }
                : { op: "invite", provider: "p", email_h: emailDigest(L, `${target}@x`) },
              G,
              st.dev,
            );
          else if (st.kind === "upgrade") w.add(st.lag ? (names[st.by] as string) : by, { op: "upgrade", gen }, G, st.dev);
          else if (st.kind === "leave")
            w.add(by, { op: "leave", seen: st.lag ? {} : w.seen(by, `d_${by.toLowerCase()}${st.dev}`) }, G, st.dev);
          else if (st.kind === "merge") {
            if (s.heads.length > 1) w.add(by, { op: "merge", parents: s.heads }, mergeEpochId(L, s.heads), st.dev);
          } else if (st.kind === "rotate") w.rotate(by, parent, gen, st.lag ? {} : { [target]: {} }, st.dev);
          else if (st.kind === "transfer")
            w.add(by, { op: "transfer", gen, member: target, seen: st.lag ? {} : w.seen(by, `d_${by.toLowerCase()}${st.dev}`) }, G, st.dev);
          else w.add(by, { op: "remove", gen, member: target, seen: st.lag ? {} : w.seen(target) }, G, st.dev);
        }
        const ref = summary(w.state());
        const shuffled = w.metas.map((m, i) => [keys[i % keys.length] as number, i, m] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        expect(summary(w.state(shuffled.map((x) => x[2])))).toBe(ref);
        expect(summary(w.state([...w.metas].reverse()))).toBe(ref);
        // invariants: the owner is a member, a gone member is not
        const s = w.state();
        expect(s.members.has(s.owner)).toBe(true);
        for (const g of s.gone) expect(s.members.has(g)).toBe(false);
      }),
      { numRuns: 400 },
    );
  });

  it("v3: only the owner upgrades; v2 and v3 invites stand for the same digest", () => {
    const w = family();
    w.add("B", { op: "upgrade", gen: 0 });
    let s = w.state();
    expect(s.upgraded).toBe(false);
    expect(reasons(s)).toEqual(["B:upgrade:not signed by the owner"]);
    w.add("A", { op: "upgrade", gen: 0 });
    w.add("C", { op: "invite", provider: "p", email: " Eve@X.org" });
    w.add("D", { op: "invite", provider: "p", email_h: emailDigest(L, "eve@x.org") });
    w.add("Z", { op: "invite", provider: "p", email_h: emailDigest(L, "z@x.org") }); // not a member: does not count
    s = w.state();
    expect(s.upgraded).toBe(true);
    expect(s.invites.map((i) => inviteDigest(L, i))).toEqual([emailDigest(L, "eve@x.org"), emailDigest(L, "eve@x.org")]);
    // a former owner's upgrade after its transfer has no effect
    const t = new World();
    t.add("A", { op: "admit", member: "B" });
    t.add("A", { op: "transfer", gen: 0, member: "B", seen: {} });
    t.add("A", { op: "upgrade", gen: 0 });
    expect(t.state().upgraded).toBe(false);
  });

  it("property: once the heads are merged one head remains, whoever merges and however many times", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), fc.array(fc.nat(3), { minLength: 1, maxLength: 3 }), (n, mergers) => {
        const names = ["A", "B", "C", "D"];
        const w = family();
        for (let i = 0; i < n; i++) w.rotate("A", G, 0, {}, String(i));
        const before = w.state();
        if (before.heads.length > 1)
          for (const i of mergers) w.add(names[i] as string, { op: "merge", parents: before.heads }, mergeEpochId(L, before.heads));
        const s = w.state();
        expect(s.heads).toHaveLength(1);
        expect(s.current).not.toBeNull();
      }),
      { numRuns: 100 },
    );
  });
});
