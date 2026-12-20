/** Format v2 membership: entries, owner role, content-addressed epochs and the deterministic state (FORMAT.md § 8). */
import { emailDigest, genesisEpochId, type MemberIdentity, mergeEpochId, rotateEpochId, signObject, verifyObject } from "@strandbox/crypto";
import { hasExactKeys, isB64, isHex64, isInt } from "./jsonl.js";
import { type ChainCursor, type ChainResult, type Heads, isHeads, validateChain, within } from "./log.js";

/** Entry versions: 2 (v2 mode), 3 (v3 mode, FORMAT.md § 8.1). */
export type EntryVersion = 2 | 3;
interface Base {
  v: EntryVersion;
  seq: number;
  prev: string;
  ts: string;
  epoch: string;
  by: string;
  sig: string;
}
/** `member-id → {device-id → head of its log/ file}` for every member gone at rotation time. */
export type Cutoff = Record<string, Heads>;
export type InviteEntry = Base & { op: "invite"; provider: string } & ({ email: string } | { email_h: string });
export type AdmitEntry = Base & { op: "admit"; member: string };
export type LeaveEntry = Base & { op: "leave"; seen: Heads };
export type RemoveEntry = Base & { op: "remove"; gen: number; member: string; seen: Heads };
export type RotateEntry = Base & { op: "rotate"; gen: number; cutoff: Cutoff };
export type TransferEntry = Base & { op: "transfer"; gen: number; member: string; seen: Heads };
export type MergeEntry = Base & { op: "merge"; parents: string[] };
export type UpgradeEntry = Base & { op: "upgrade"; gen: number };
export type MembershipEntry = InviteEntry | AdmitEntry | LeaveEntry | RemoveEntry | RotateEntry | TransferEntry | MergeEntry | UpgradeEntry;

export type MembershipOp =
  | { op: "invite"; provider: string; email: string }
  | { op: "invite"; provider: string; email_h: string }
  | { op: "upgrade"; gen: number }
  | { op: "admit"; member: string }
  | { op: "leave"; seen: Heads }
  | { op: "remove"; gen: number; member: string; seen: Heads }
  | { op: "rotate"; gen: number; cutoff: Cutoff }
  | { op: "transfer"; gen: number; member: string; seen: Heads }
  | { op: "merge"; parents: string[] };

const BASE = ["v", "seq", "prev", "ts", "epoch", "by", "op", "sig"];
const EXTRA: Record<string, string[]> = {
  invite: ["provider", "email"],
  invite3: ["provider", "email_h"],
  upgrade: ["gen"],
  admit: ["member"],
  leave: ["seen"],
  remove: ["gen", "member", "seen"],
  rotate: ["gen", "cutoff"],
  transfer: ["gen", "member", "seen"],
  merge: ["parents"],
};
/** Issue reasons for entries that are chain-valid but have no effect (identical in TypeScript and Python). */
export const NOT_OWNER = "not signed by the owner";
export const OWNER_CANNOT_LEAVE = "the owner cannot leave";

/** The digest an invite stands for: its `email_h` (v3) or the digest of its `email` (v2). */
export const inviteDigest = (listId: string, i: InviteEntry): string => ("email_h" in i ? i.email_h : emailDigest(listId, i.email));

/** `p.v` defaults to 3; v2 entries (with `email` in clear) are written only in v2 mode. */
export function buildMembershipEntry(
  id: MemberIdentity,
  p: { seq: number; prev: string; ts: string; epoch: string; v?: EntryVersion },
  op: MembershipOp,
): MembershipEntry {
  const { v = 3, ...rest } = p;
  return signObject("membership", { v, ...rest, by: id.memberId, ...op }, id.edSeed, 2) as MembershipEntry;
}

export type AuthorResolver = (memberId: string) => { edPub: Uint8Array; deviceIds: Set<string> } | null;

const isEpochId = (x: unknown): x is string => typeof x === "string" && /^e_[a-z2-7]{32}$/.test(x);
const isCutoff = (x: unknown): x is Cutoff =>
  typeof x === "object" && x !== null && !Array.isArray(x) && Object.entries(x).every(([k, v]) => /^[a-z2-7]+$/.test(k) && isHeads(v));

/**
 * `versions`: the entry versions the list allows (`[3]` for a list created in v3, `[2, 3]` for one created in v2).
 */
export function checkMembershipEntry(
  o: Record<string, unknown>,
  deviceId: string,
  resolve: AuthorResolver,
  versions: readonly EntryVersion[] = [2, 3],
): MembershipEntry {
  const op = o.op as string;
  if (!Object.hasOwn(EXTRA, op) || op === "invite3") throw new Error("unknown op");
  const extra = EXTRA[op === "invite" && o.v === 3 ? "invite3" : op] as string[];
  if (!hasExactKeys(o, [...BASE, ...extra])) throw new Error("unexpected fields");
  if (!versions.includes(o.v as EntryVersion) || (op === "upgrade" && o.v !== 3)) throw new Error("unknown entry version");
  if (!isInt(o.seq, 1) || !isEpochId(o.epoch) || !isHex64(o.prev) || typeof o.ts !== "string" || typeof o.by !== "string")
    throw new Error("invalid fields");
  if (o.op === "invite" && (typeof o.provider !== "string" || (o.v === 3 ? !isB64(o.email_h, 32) : typeof o.email !== "string")))
    throw new Error("invalid invite");
  if ("member" in o && typeof o.member !== "string") throw new Error("invalid member");
  if ("gen" in o && !isInt(o.gen, 0)) throw new Error("invalid gen");
  if ("seen" in o && !isHeads(o.seen)) throw new Error("invalid seen");
  if (o.op === "rotate" && !isCutoff(o.cutoff)) throw new Error("invalid cutoff");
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
  versions: readonly EntryVersion[] = [2, 3],
): ChainResult<MembershipEntry> => validateChain(bytes, from, (o) => checkMembershipEntry(o, deviceId, resolve, versions));

/** A chain-valid entry with where it comes from. */
export interface EntryMeta {
  entry: MembershipEntry;
  device: string;
  /** Line hash of the entry. */
  hash: string;
}

export interface EpochNode {
  id: string;
  kind: "genesis" | "rotate" | "merge";
  parents: string[];
  /** Members that were gone when the epoch (or one of its ancestors) was created by a rotation. */
  excluded: Set<string>;
}

export interface MembershipState {
  genesis: string;
  nodes: Map<string, EpochNode>;
  /** Epochs that are not a parent of another epoch, sorted. */
  heads: string[];
  /** The single head, or null while a merge is needed. */
  current: string | null;
  /** Owners by generation; the last one is the current owner. */
  owners: string[];
  owner: string;
  /** Everyone ever admitted (members and gone members). */
  admitted: Set<string>;
  /** Removed members and members who left. */
  gone: Set<string>;
  members: Set<string>;
  /** Invites whose author is a current member. */
  invites: InviteEntry[];
  /** Valid rotate entries. */
  rotations: RotateEntry[];
  /** A valid `upgrade` entry exists: the list (created in v2) is in v3 mode (FORMAT.md § 8.7). */
  upgraded: boolean;
  /** Chain-valid entries that have no effect and must be reported. */
  rejected: { meta: EntryMeta; reason: string }[];
}

type Limiter = EntryMeta & { entry: LeaveEntry | RemoveEntry | TransferEntry };
/** Is `e` within `x` (an entry of the same member carrying `seen`)? FORMAT.md § 8.1. */
const isWithin = (e: EntryMeta, x: Limiter): boolean =>
  e.device === x.device ? e.entry.seq < x.entry.seq : within(x.entry.seen, e.device, e.entry.seq);

/** Deterministic membership state: a pure function of the set of chain-valid entries (FORMAT.md § 8.2, § 8.4). */
export function computeMembership(listId: string, creator: string, metas: EntryMeta[]): MembershipState {
  const of = <K extends MembershipEntry["op"]>(op: K) =>
    metas.filter((m) => m.entry.op === op) as (EntryMeta & { entry: Extract<MembershipEntry, { op: K }> })[];
  const admits = of("admit");
  const removes = of("remove");
  const transfers = [...of("transfer")].sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));

  // admitted by someone, ignoring limits (used only to validate a transfer target)
  const loose = new Set([creator]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const a of admits)
      if (loose.has(a.entry.by) && !loose.has(a.entry.member)) {
        loose.add(a.entry.member);
        changed = true;
      }
  }

  // owners and the transfer that ends each generation
  const owners = [creator];
  const ends: Limiter[] = [];
  const ownerOk = (m: EntryMeta & { entry: RemoveEntry | RotateEntry | TransferEntry | UpgradeEntry }, upTo = ends.length): boolean => {
    const g = m.entry.gen;
    if (g > upTo || owners[g] !== m.entry.by) return false;
    const t = ends[g];
    return !t || t === m || isWithin(m, t);
  };
  for (let g = 0; ; g++) {
    const removedBefore = (t: Limiter) =>
      new Set(
        removes
          .filter(
            (r) =>
              r.entry.member !== r.entry.by &&
              (r.entry.gen < g ? ownerOk(r, g - 1) : r.entry.gen === g && r.entry.by === owners[g] && isWithin(r, t)),
          )
          .map((r) => r.entry.member),
      );
    const t = transfers.find(
      (c) =>
        c.entry.gen === g &&
        c.entry.by === owners[g] &&
        c.entry.member !== c.entry.by &&
        loose.has(c.entry.member) &&
        !removedBefore(c).has(c.entry.member),
    );
    if (!t) break;
    ends.push(t);
    owners.push(t.entry.member);
  }
  const owner = owners.at(-1) as string;

  const rejected: MembershipState["rejected"] = [];
  const validRemoves = removes.filter((r) => ownerOk(r) && r.entry.member !== r.entry.by);
  const upgrades = of("upgrade");
  for (const m of [...removes, ...of("rotate"), ...transfers, ...upgrades])
    if (!ownerOk(m) || (m.entry.op === "remove" && m.entry.member === m.entry.by)) rejected.push({ meta: m, reason: NOT_OWNER });
  const leaves = of("leave").filter((l) => {
    if (l.entry.by !== owner) return true;
    rejected.push({ meta: l, reason: OWNER_CANNOT_LEAVE });
    return false;
  });

  // limits: entries of a gone member count only if within a removal / leave of that member
  const limiters = new Map<string, Limiter[]>();
  for (const r of validRemoves) limiters.set(r.entry.member, [...(limiters.get(r.entry.member) ?? []), r]);
  for (const l of leaves) limiters.set(l.entry.by, [...(limiters.get(l.entry.by) ?? []), l]);
  const counts = (m: EntryMeta): boolean => {
    const ls = limiters.get(m.entry.by);
    return !ls || ls.some((x) => x !== m && isWithin(m, x));
  };
  const admitted = new Set(owners); // an owner was chosen by its predecessor: it counts as admitted
  for (let changed = true; changed; ) {
    changed = false;
    for (const a of admits)
      if (admitted.has(a.entry.by) && !admitted.has(a.entry.member) && counts(a)) {
        admitted.add(a.entry.member);
        changed = true;
      }
  }
  const gone = new Set([...limiters.keys()].filter((m) => admitted.has(m)));
  const members = new Set([...admitted].filter((m) => !gone.has(m)));

  // epochs
  const genesis = genesisEpochId(listId);
  const nodes = new Map<string, EpochNode>([[genesis, { id: genesis, kind: "genesis", parents: [], excluded: new Set() }]]);
  const rotations = of("rotate").filter((r) => ownerOk(r));
  const merges = of("merge").filter(
    (m) => admitted.has(m.entry.by) && counts(m) && mergeEpochId(listId, m.entry.parents) === m.entry.epoch,
  );
  for (let changed = true; changed; ) {
    changed = false;
    for (const r of rotations) {
      const id = rotateEpochId(listId, r.entry.epoch, r.hash);
      const p = nodes.get(r.entry.epoch);
      if (!p || nodes.has(id)) continue;
      nodes.set(id, { id, kind: "rotate", parents: [p.id], excluded: new Set([...p.excluded, ...Object.keys(r.entry.cutoff)]) });
      changed = true;
    }
    for (const m of merges) {
      const ps = m.entry.parents.map((id) => nodes.get(id));
      if (nodes.has(m.entry.epoch) || ps.some((p) => !p)) continue;
      nodes.set(m.entry.epoch, {
        id: m.entry.epoch,
        kind: "merge",
        parents: [...m.entry.parents],
        excluded: new Set(ps.flatMap((p) => [...(p as EpochNode).excluded])),
      });
      changed = true;
    }
  }
  const hasChild = new Set([...nodes.values()].flatMap((n) => n.parents));
  const heads = [...nodes.keys()].filter((id) => !hasChild.has(id)).sort();
  const cmp = (a: EntryMeta, b: EntryMeta) => (a.device !== b.device ? (a.device < b.device ? -1 : 1) : a.entry.seq - b.entry.seq);
  return {
    genesis,
    nodes,
    heads,
    current: heads.length === 1 ? (heads[0] as string) : null,
    owners,
    owner,
    admitted,
    gone,
    members,
    invites: of("invite")
      .filter((i) => members.has(i.entry.by))
      .sort(cmp)
      .map((i) => i.entry),
    rotations: rotations.sort(cmp).map((r) => r.entry),
    upgraded: upgrades.some((u) => ownerOk(u)),
    rejected: rejected.sort((a, b) => cmp(a.meta, b.meta)),
  };
}
