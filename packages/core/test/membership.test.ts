import { genesisEpochId, mergeEpochId, removeEpochId, sha256Hex, utf8 } from "@strandbox/crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeMembership,
  type EntryMeta,
  type Heads,
  type MembershipEntry,
  type MembershipOp,
  type MembershipState,
} from "../src/index.js";

const L = "list";
const G = genesisEpochId(L);
const H = "0".repeat(64);

/** Builds unsigned entries (computeMembership works on chain-valid entries; signatures are checked before). */
class World {
  metas: EntryMeta[] = [];
  private seq = new Map<string, number>();
  add(by: string, epoch: string, op: MembershipOp): EntryMeta {
    const device = `d_${by.toLowerCase()}`;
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
  /** Heads of every membership log as seen by someone who has read `upTo` (default: everything so far). */
  seen(upTo: EntryMeta[] = this.metas): Heads {
    const h: Heads = {};
    for (const m of upTo) h[m.device] = [Math.max(h[m.device]?.[0] ?? 0, m.entry.seq), H];
    return h;
  }
  remove(by: string, epoch: string, member: string, seen: Heads = this.seen()): { meta: EntryMeta; id: string } {
    const { [`d_${by.toLowerCase()}`]: _own, ...others } = seen;
    const meta = this.add(by, epoch, { op: "remove", member, seen: others, cutoff: {} });
    return { meta, id: removeEpochId(L, epoch, meta.hash) };
  }
  state(metas = this.metas): MembershipState {
    return computeMembership(L, "A", metas);
  }
}
const members = (s: MembershipState, id = s.current as string) => [...(s.nodes.get(id)?.members ?? [])].sort();
const summary = (s: MembershipState) =>
  JSON.stringify({
    heads: s.heads,
    current: s.current,
    ignored: [...s.ignored].sort(),
    nodes: [...s.nodes.values()].map((n) => [n.id, [...n.members].sort(), [...n.removed].sort()]).sort(),
  });
function family(): World {
  const w = new World();
  for (const m of ["B", "C", "D"]) w.add("A", G, { op: "admit", member: m });
  return w;
}

describe("v2 membership state", () => {
  it("transitive admissions from the creator; entries by non-members are not accepted", () => {
    const w = new World();
    w.add("B", G, { op: "admit", member: "C" });
    w.add("A", G, { op: "admit", member: "B" });
    w.add("X", G, { op: "admit", member: "Y" });
    expect(members(w.state())).toEqual(["A", "B", "C"]);
  });

  it("concurrent removals create sibling epochs; the merge epoch applies the union of removals", () => {
    const w = family();
    const view = w.seen();
    const r1 = w.remove("A", G, "C", view);
    const r2 = w.remove("B", G, "D", view);
    let s = w.state();
    expect(s.heads).toEqual([r1.id, r2.id].sort());
    expect(s.current).toBeNull();
    expect(members(s, r1.id)).toEqual(["A", "B", "D"]);
    expect(members(s, r2.id)).toEqual(["A", "B", "C"]);
    const m = mergeEpochId(L, [r1.id, r2.id]);
    w.add("A", m, { op: "merge", parents: [r1.id, r2.id].sort() });
    s = w.state();
    expect(s.current).toBe(m);
    expect(members(s)).toEqual(["A", "B"]);
    // a second, concurrent merge by B declares the same epoch: nothing changes
    w.add("B", m, { op: "merge", parents: [r1.id, r2.id].sort() });
    expect(w.state().current).toBe(m);
    expect(w.state().heads).toEqual([m]);
    // C and D are in the removed set of the merge and cannot declare or join it
    w.add("C", m, { op: "merge", parents: [r1.id, r2.id].sort() });
    w.add("A", m, { op: "admit", member: "C" });
    expect(members(w.state())).toEqual(["A", "B"]);
  });

  it("merges of different head sets converge with one more merge", () => {
    const w = family();
    w.add("A", G, { op: "admit", member: "E" });
    const view = w.seen();
    const r1 = w.remove("A", G, "C", view);
    const r2 = w.remove("B", G, "D", view);
    const m12 = mergeEpochId(L, [r1.id, r2.id]);
    w.add("A", m12, { op: "merge", parents: [r1.id, r2.id].sort() }); // A has not seen r3
    const r3 = w.remove("E", G, "C", view);
    let s = w.state();
    expect(s.heads).toEqual([m12, r3.id].sort());
    const top = mergeEpochId(L, s.heads);
    w.add("B", top, { op: "merge", parents: s.heads });
    s = w.state();
    expect(s.heads).toEqual([top]);
    expect(members(s)).toEqual(["A", "B", "E"]);
  });

  it("a concurrent third-party removal by a member who is being removed is void", () => {
    const w = family();
    const view = w.seen();
    const r2 = w.remove("B", G, "D", view);
    const r3 = w.remove("D", G, "C", view); // honest and concurrent, but indistinguishable from a late one
    const s = w.state();
    expect(s.ignored.has(r3.id)).toBe(true);
    expect(s.current).toBe(r2.id);
    expect(members(s)).toEqual(["A", "B", "C"]);
  });

  it("mutual removal: the senior member's removal wins, whatever the junior declares", () => {
    for (const lie of [false, true]) {
      const w = family(); // A is the creator; B, C, D were admitted by A
      const view = w.seen();
      const rA = w.remove("A", G, "B", view);
      const rB = w.remove("B", G, "A", lie ? {} : view);
      const s = w.state();
      expect(s.ignored.has(rB.id)).toBe(true);
      expect(s.current).toBe(rA.id);
      expect(members(s)).toEqual(["A", "C", "D"]);
    }
    // between members of the same depth, the lower member id is senior
    const w = family();
    const view = w.seen();
    const rC = w.remove("C", G, "B", view);
    const rB = w.remove("B", G, "C", view);
    const s = w.state();
    expect(s.current).toBe(rB.id);
    expect(s.ignored.has(rC.id)).toBe(true);
    expect(members(s)).toEqual(["A", "B", "D"]);
  });

  it("a removed member's late admit does not enter the new epoch", () => {
    const w = family();
    const r = w.remove("A", G, "B");
    w.add("B", G, { op: "admit", member: "P" }); // back-dated at the old epoch, beyond r.seen
    const s = w.state();
    expect(s.current).toBe(r.id);
    expect(members(s)).toEqual(["A", "C", "D"]);
    expect(members(s, G)).toContain("P"); // only a member of the old epoch, whose keys B already has
  });

  it("an admit the remover had seen stays; one it had not seen must be redone in the new epoch", () => {
    const w = family();
    const view = w.seen();
    w.add("C", G, { op: "admit", member: "E" }); // concurrent with the removal below
    const r = w.remove("A", G, "B", view);
    expect(members(w.state())).toEqual(["A", "C", "D"]);
    w.add("C", r.id, { op: "admit", member: "E" });
    expect(members(w.state())).toEqual(["A", "C", "D", "E"]);
  });

  it("a removed member's late removal of a third party is void; a void entry cuts nothing", () => {
    const w = family();
    const r = w.remove("A", G, "B");
    const late = w.remove("B", G, "C", {}); // B lies about what it saw
    let s = w.state();
    expect(s.ignored.has(late.id)).toBe(true);
    expect(s.current).toBe(r.id);
    expect(members(s)).toEqual(["A", "C", "D"]);
    // C later removes D: it is beyond the (void) late removal's view, yet valid
    const r2 = w.remove("C", r.id, "D");
    s = w.state();
    expect(s.current).toBe(r2.id);
    expect(members(s)).toEqual(["A", "C"]);
  });

  it("a ring of concurrent removals is resolved from its most senior author", () => {
    const w = family();
    const view = w.seen();
    const rA = w.remove("A", G, "B", view);
    const rB = w.remove("B", G, "C", view);
    const rC = w.remove("C", G, "A", view);
    const s = w.state();
    // A (creator) applies first: B's removal of C is void, so C's removal of A stands
    expect([...s.ignored]).toEqual([rB.id]);
    expect(s.heads).toEqual([rA.id, rC.id].sort());
  });

  it("a removed member cannot be re-admitted", () => {
    const w = family();
    const r = w.remove("A", G, "B");
    w.add("A", r.id, { op: "admit", member: "B" });
    expect(members(w.state())).toEqual(["A", "C", "D"]);
  });

  it("property: the state does not depend on the order entries are read in", () => {
    const names = ["A", "B", "C", "D", "E"];
    const step = fc.record({
      by: fc.nat(4),
      target: fc.nat(4),
      kind: fc.constantFrom("admit", "remove", "merge", "stale"),
      at: fc.nat(9),
      lag: fc.nat(3),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 14 }), fc.array(fc.nat(1000), { minLength: 14, maxLength: 14 }), (steps, keys) => {
        const w = new World();
        for (const m of ["B", "C"]) w.add("A", G, { op: "admit", member: m });
        for (const st of steps) {
          const s = w.state();
          const ids = [...s.nodes.keys()];
          const epoch = st.kind === "stale" ? (ids[st.at % ids.length] as string) : (s.heads[st.at % s.heads.length] as string);
          const by = names[st.by] as string;
          const target = names[st.target] as string;
          if (st.kind === "merge") {
            if (s.heads.length > 1) w.add(by, mergeEpochId(L, s.heads), { op: "merge", parents: s.heads });
          } else if (st.kind === "admit") w.add(by, epoch, { op: "admit", member: target });
          else w.remove(by, epoch, target, w.seen(w.metas.slice(0, Math.max(0, w.metas.length - st.lag))));
        }
        const ref = summary(w.state());
        const shuffled = w.metas.map((m, i) => [keys[i % keys.length] as number, i, m] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        expect(summary(w.state(shuffled.map((x) => x[2])))).toBe(ref);
        expect(summary(w.state([...w.metas].reverse()))).toBe(ref);
      }),
      { numRuns: 300 },
    );
  });

  it("property: once every client merges the heads it sees, one head remains and a second round changes nothing", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(3), fc.nat(3)), { minLength: 1, maxLength: 4 }),
        fc.array(fc.nat(3), { minLength: 1, maxLength: 3 }),
        (removals, mergers) => {
          const names = ["A", "B", "C", "D"];
          const w = family();
          const view = w.seen();
          for (const [by, target] of removals) if (by !== target) w.remove(names[by] as string, G, names[target] as string, view);
          // every client sees the same files; each merging client declares the merge of the heads
          const before = w.state();
          if (before.heads.length > 1)
            for (const i of mergers) w.add(names[i] as string, mergeEpochId(L, before.heads), { op: "merge", parents: before.heads });
          const s = w.state();
          const eligible = names.filter((n) => before.heads.every((h) => before.nodes.get(h)?.members.has(n)));
          if (before.heads.length > 1 && !mergers.some((i) => eligible.includes(names[i] as string))) expect(s.heads).toEqual(before.heads);
          else {
            // one head, and a second round has nothing to merge
            expect(s.heads).toHaveLength(1);
            expect(s.current).not.toBeNull();
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
