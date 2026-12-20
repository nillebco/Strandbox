/** Format v2 membership: entries, content-addressed epochs and the deterministic membership state (FORMAT.md § 8). */
import { genesisEpochId, type MemberIdentity, mergeEpochId, removeEpochId, signObject, verifyObject } from "@strandbox/crypto";
import { hasExactKeys, isHex64, isInt } from "./jsonl.js";
import { type ChainCursor, type ChainResult, FORMAT_VERSION, type Heads, isHeads, validateChain, within } from "./log.js";

interface Base {
  v: 2;
  seq: number;
  prev: string;
  ts: string;
  epoch: string;
  by: string;
  sig: string;
}
export type InviteEntry = Base & { op: "invite"; provider: string; email: string };
export type AdmitEntry = Base & { op: "admit"; member: string };
export type RemoveEntry = Base & { op: "remove"; member: string; seen: Heads; cutoff: Heads };
export type MergeEntry = Base & { op: "merge"; parents: string[] };
export type MembershipEntry = InviteEntry | AdmitEntry | RemoveEntry | MergeEntry;

export type MembershipOp =
  | { op: "invite"; provider: string; email: string }
  | { op: "admit"; member: string }
  | { op: "remove"; member: string; seen: Heads; cutoff: Heads }
  | { op: "merge"; parents: string[] };

const BASE = ["v", "seq", "prev", "ts", "epoch", "by", "op", "sig"];
const EXTRA: Record<string, string[]> = {
  invite: ["provider", "email"],
  admit: ["member"],
  remove: ["member", "seen", "cutoff"],
  merge: ["parents"],
};

export function buildMembershipEntry(
  id: MemberIdentity,
  p: { seq: number; prev: string; ts: string; epoch: string },
  op: MembershipOp,
): MembershipEntry {
  return signObject("membership", { v: 2 as const, ...p, by: id.memberId, ...op }, id.edSeed, 2) as MembershipEntry;
}

export type AuthorResolver = (memberId: string) => { edPub: Uint8Array; deviceIds: Set<string> } | null;

const isEpochId = (x: unknown): x is string => typeof x === "string" && /^e_[a-z2-7]{32}$/.test(x);

export function checkMembershipEntry(o: Record<string, unknown>, deviceId: string, resolve: AuthorResolver): MembershipEntry {
  const extra = EXTRA[o.op as string];
  if (!extra) throw new Error("unknown op");
  if (!hasExactKeys(o, [...BASE, ...extra])) throw new Error("unexpected fields");
  if (o.v !== FORMAT_VERSION) throw new Error("unknown entry version");
  if (!isInt(o.seq, 1) || !isEpochId(o.epoch) || !isHex64(o.prev) || typeof o.ts !== "string" || typeof o.by !== "string")
    throw new Error("invalid fields");
  if (o.op === "invite" && (typeof o.provider !== "string" || typeof o.email !== "string")) throw new Error("invalid invite");
  if ((o.op === "admit" || o.op === "remove") && typeof o.member !== "string") throw new Error("invalid member");
  if (o.op === "remove" && !(isHeads(o.seen) && isHeads(o.cutoff))) throw new Error("invalid seen/cutoff");
  if (o.op === "merge") {
    const p = o.parents;
    if (!Array.isArray(p) || p.length < 2 || !p.every(isEpochId) || p.some((x, i) => i > 0 && !((p[i - 1] as string) < x)))
      throw new Error("invalid parents");
  }
  const author = resolve(o.by);
  if (!author) throw new Error("unknown author");
  if (!author.deviceIds.has(deviceId)) throw new Error("device not listed for the author");
  if (!verifyObject("membership", o, author.edPub, 2)) throw new Error("invalid signature");
  return o as unknown as MembershipEntry;
}

export const validateMembershipFile = (
  bytes: Uint8Array,
  from: ChainCursor,
  deviceId: string,
  resolve: AuthorResolver,
): ChainResult<MembershipEntry> => validateChain(bytes, from, (o) => checkMembershipEntry(o, deviceId, resolve));

/** A chain-valid entry with where it comes from. */
export interface EntryMeta {
  entry: MembershipEntry;
  device: string;
  /** Line hash of the entry. */
  hash: string;
}

export interface EpochNode {
  id: string;
  kind: "genesis" | "remove" | "merge";
  parents: string[];
  base: Set<string>;
  members: Set<string>;
  removed: Set<string>;
  /** The remove entry that created the epoch. */
  cause?: EntryMeta;
}

export interface MembershipState {
  genesis: string;
  nodes: Map<string, EpochNode>;
  /** Epochs created by a void remove entry, and their descendants. */
  ignored: Set<string>;
  /** Non-ignored epochs that are not a parent of another non-ignored epoch, sorted. */
  heads: string[];
  /** The single head, or null while a merge is needed. */
  current: string | null;
  /** Accepted invites. */
  invites: { entry: InviteEntry; device: string }[];
  /** Non-void remove entries. */
  removals: (EntryMeta & { entry: RemoveEntry })[];
  /** For each non-ignored epoch: the accepted entries that created a child of it. */
  superseders: Map<string, { device: string; seq: number }[]>;
}

const entryWithin = (m: EntryMeta, r: EntryMeta & { entry: RemoveEntry }): boolean =>
  m.device === r.device ? m.entry.seq < r.entry.seq : within(r.entry.seen, m.device, m.entry.seq);

/** Deterministic membership state: least fixed point of FORMAT.md § 8.2, then § 8.3 and § 8.4. */
export function computeMembership(listId: string, creator: string, metas: EntryMeta[]): MembershipState {
  const genesis = genesisEpochId(listId);
  const nodes = new Map<string, EpochNode>();
  nodes.set(genesis, {
    id: genesis,
    kind: "genesis",
    parents: [],
    base: new Set([creator]),
    members: new Set([creator]),
    removed: new Set(),
  });
  const accepted = new Set<EntryMeta>();
  const admitsAt = new Map<string, EntryMeta[]>();

  const recompute = () => {
    for (const n of nodes.values()) {
      if (n.kind === "remove") {
        const r = n.cause as EntryMeta & { entry: RemoveEntry };
        const p = nodes.get(n.parents[0] as string) as EpochNode;
        n.base = new Set(p.base);
        for (const a of admitsAt.get(p.id) ?? [])
          if (entryWithin(a, r) && !p.removed.has((a.entry as AdmitEntry).member)) n.base.add((a.entry as AdmitEntry).member);
        n.base.delete(r.entry.member);
      } else if (n.kind === "merge") {
        const ps = n.parents.map((id) => nodes.get(id) as EpochNode);
        n.base = new Set([...(ps[0] as EpochNode).members].filter((m) => ps.every((p) => p.members.has(m))));
      }
      n.members = new Set(n.base);
      for (const a of admitsAt.get(n.id) ?? [])
        if (!n.removed.has((a.entry as AdmitEntry).member)) n.members.add((a.entry as AdmitEntry).member);
    }
  };

  for (let changed = true; changed; ) {
    changed = false;
    for (const m of metas) {
      if (accepted.has(m)) continue;
      const e = m.entry;
      if (e.op === "merge") {
        const ps = e.parents.map((id) => nodes.get(id));
        if (ps.some((p) => !p) || mergeEpochId(listId, e.parents) !== e.epoch) continue;
        if (!ps.every((p) => (p as EpochNode).members.has(e.by))) continue;
        accepted.add(m);
        if (!nodes.has(e.epoch)) {
          const removed = new Set<string>();
          for (const p of ps) for (const x of (p as EpochNode).removed) removed.add(x);
          nodes.set(e.epoch, { id: e.epoch, kind: "merge", parents: [...e.parents], base: new Set(), members: new Set(), removed });
        }
      } else {
        const p = nodes.get(e.epoch);
        if (!p?.members.has(e.by)) continue;
        accepted.add(m);
        if (e.op === "admit") admitsAt.set(p.id, [...(admitsAt.get(p.id) ?? []), m]);
        else if (e.op === "remove") {
          const id = removeEpochId(listId, e.epoch, m.hash);
          nodes.set(id, {
            id,
            kind: "remove",
            parents: [p.id],
            base: new Set(),
            members: new Set(),
            removed: new Set([...p.removed, e.member]),
            cause: m,
          });
        }
      }
      changed = true;
    }
    if (changed) recompute();
  }

  // Seniority (§ 8.3): admission depth from the creator, then member id. Smaller = more senior.
  const depth = new Map<string, number>([[creator, 0]]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of accepted) {
      if (m.entry.op !== "admit") continue;
      const d = depth.get(m.entry.by);
      if (d !== undefined && d + 1 < (depth.get(m.entry.member) ?? Number.POSITIVE_INFINITY)) {
        depth.set(m.entry.member, d + 1);
        changed = true;
      }
    }
  }
  const rank = (x: string): [number, string] => [depth.get(x) ?? Number.MAX_SAFE_INTEGER, x];
  const senior = (a: string, b: string) => {
    const [da, ia] = rank(a);
    const [db, ib] = rank(b);
    return da !== db ? da < db : ia < ib;
  };

  // § 8.3: void the late removals of removed members; in a mutual removal the senior side wins.
  const rems = [...nodes.values()].filter((n) => n.kind === "remove").map((n) => n.cause as EntryMeta & { entry: RemoveEntry });
  const cuts = (r: (typeof rems)[number], e: (typeof rems)[number]) =>
    r !== e && r.entry.member === e.entry.by && !entryWithin(e, r) && !(e.entry.member === r.entry.by && senior(e.entry.by, r.entry.by));
  const valid = new Set<EntryMeta>();
  const voided = new Set<EntryMeta>();
  for (;;) {
    const newValid: EntryMeta[] = [];
    const newVoid: EntryMeta[] = [];
    const undecided = rems.filter((e) => !valid.has(e) && !voided.has(e));
    if (undecided.length === 0) break;
    for (const e of undecided) {
      const c = rems.filter((r) => !voided.has(r) && cuts(r, e));
      if (c.length === 0) newValid.push(e);
      else if (c.some((r) => valid.has(r))) newVoid.push(e);
    }
    if (newValid.length + newVoid.length === 0) {
      // A ring of removals: the entry of the most senior author applies first.
      newValid.push(
        undecided.reduce((a, b) => {
          if (a.entry.by !== b.entry.by) return senior(a.entry.by, b.entry.by) ? a : b;
          return a.device !== b.device ? (a.device < b.device ? a : b) : a.entry.seq < b.entry.seq ? a : b;
        }),
      );
    }
    for (const e of newValid) valid.add(e);
    for (const e of newVoid) voided.add(e);
  }
  const ignored = new Set<string>();
  for (const n of nodes.values()) if ((n.cause && voided.has(n.cause)) || n.parents.some((p) => ignored.has(p))) ignored.add(n.id);

  const superseders = new Map<string, { device: string; seq: number }[]>();
  const hasChild = new Set<string>();
  for (const n of nodes.values()) {
    if (ignored.has(n.id)) continue;
    for (const p of n.parents) hasChild.add(p);
  }
  for (const m of accepted) {
    const e = m.entry;
    const parents = e.op === "remove" && !voided.has(m) ? [e.epoch] : e.op === "merge" && !ignored.has(e.epoch) ? e.parents : [];
    for (const p of parents) superseders.set(p, [...(superseders.get(p) ?? []), { device: m.device, seq: e.seq }]);
  }
  const heads = [...nodes.keys()].filter((id) => !ignored.has(id) && !hasChild.has(id)).sort();
  return {
    genesis,
    nodes,
    ignored,
    heads,
    current: heads.length === 1 ? (heads[0] as string) : null,
    invites: [...accepted].filter((m) => m.entry.op === "invite").map((m) => ({ entry: m.entry as InviteEntry, device: m.device })),
    removals: rems.filter((r) => !voided.has(r)),
    superseders,
  };
}
