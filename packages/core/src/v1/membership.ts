import { type MemberIdentity, signObject, verifyObject } from "@strandbox/crypto";
import { hasExactKeys, isHex64, isInt } from "../jsonl.js";
import { type ChainCursor, type ChainResult, FORMAT_VERSION, validateChain } from "./log.js";

interface Base {
  v: 1;
  seq: number;
  prev: string;
  ts: string;
  epoch: number;
  by: string;
  sig: string;
}
export type MembershipEntry =
  | (Base & { op: "invite"; provider: string; email: string })
  | (Base & { op: "admit"; member: string })
  | (Base & { op: "remove"; member: string; new_epoch: number });

export type MembershipOp =
  { op: "invite"; provider: string; email: string } | { op: "admit"; member: string } | { op: "remove"; member: string; new_epoch: number };

const BASE = ["v", "seq", "prev", "ts", "epoch", "by", "op", "sig"];
const EXTRA: Record<string, string[]> = { invite: ["provider", "email"], admit: ["member"], remove: ["member", "new_epoch"] };

export function buildMembershipEntry(
  id: MemberIdentity,
  p: { seq: number; prev: string; ts: string; epoch: number },
  op: MembershipOp,
): MembershipEntry {
  return signObject("membership", { v: 1 as const, ...p, by: id.memberId, ...op }, id.edSeed) as MembershipEntry;
}

export type AuthorResolver = (memberId: string) => { edPub: Uint8Array; deviceIds: Set<string> } | null;

export function checkMembershipEntry(o: Record<string, unknown>, deviceId: string, resolve: AuthorResolver): MembershipEntry {
  const extra = EXTRA[o.op as string];
  if (!extra) throw new Error("unknown op");
  if (!hasExactKeys(o, [...BASE, ...extra])) throw new Error("unexpected fields");
  if (o.v !== FORMAT_VERSION) throw new Error("unknown entry version");
  if (!isInt(o.seq, 1) || !isInt(o.epoch, 1) || !isHex64(o.prev) || typeof o.ts !== "string" || typeof o.by !== "string")
    throw new Error("invalid fields");
  if (o.op === "invite" && (typeof o.provider !== "string" || typeof o.email !== "string")) throw new Error("invalid invite");
  if ((o.op === "admit" || o.op === "remove") && typeof o.member !== "string") throw new Error("invalid member");
  if (o.op === "remove" && !(isInt(o.new_epoch, 2) && (o.new_epoch as number) > (o.epoch as number))) throw new Error("invalid new_epoch");
  const author = resolve(o.by);
  if (!author) throw new Error("unknown author");
  if (!author.deviceIds.has(deviceId)) throw new Error("device not listed for the author");
  if (!verifyObject("membership", o, author.edPub)) throw new Error("invalid signature");
  return o as unknown as MembershipEntry;
}

export const validateMembershipFile = (
  bytes: Uint8Array,
  from: ChainCursor,
  deviceId: string,
  resolve: AuthorResolver,
): ChainResult<MembershipEntry> => validateChain(bytes, from, (o) => checkMembershipEntry(o, deviceId, resolve));

export interface MembershipState {
  /** Creator + admitted members (including removed ones). */
  admitted: Set<string>;
  /** member-id → first epoch the member is excluded from. */
  removedAt: Map<string, number>;
  active: Set<string>;
  currentEpoch: number;
  invites: Extract<MembershipEntry, { op: "invite" }>[];
}

/**
 * Computes the membership state. An entry by a member removed at epoch R is valid only if its epoch < R
 * (so two concurrent cross-removals both apply, as the spec says).
 * A removed member cannot be re-admitted (v1).
 */
export function computeMembership(creator: string, entries: MembershipEntry[]): MembershipState {
  let removedAt = new Map<string, number>();
  let admitted = new Set<string>([creator]);
  const ok = (e: MembershipEntry, adm: Set<string>, rem: Map<string, number>) => {
    if (!adm.has(e.by)) return false;
    const r = rem.get(e.by);
    return r === undefined || e.epoch < r;
  };
  for (let iter = 0; iter < 64; iter++) {
    const adm = new Set<string>([creator]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const e of entries)
        if (e.op === "admit" && !adm.has(e.member) && ok(e, adm, removedAt)) {
          adm.add(e.member);
          grew = true;
        }
    }
    const rem = new Map<string, number>();
    for (const e of entries)
      if (e.op === "remove" && ok(e, adm, removedAt)) {
        const prev = rem.get(e.member);
        rem.set(e.member, prev === undefined ? e.new_epoch : Math.min(prev, e.new_epoch));
      }
    const same =
      adm.size === admitted.size &&
      [...adm].every((x) => admitted.has(x)) &&
      rem.size === removedAt.size &&
      [...rem].every(([k, v]) => removedAt.get(k) === v);
    admitted = adm;
    removedAt = rem;
    if (same) break;
  }
  const valid = entries.filter((e) => ok(e, admitted, removedAt));
  let currentEpoch = 1;
  for (const e of valid) if (e.op === "remove") currentEpoch = Math.max(currentEpoch, e.new_epoch);
  const active = new Set([...admitted].filter((m) => !removedAt.has(m)));
  return {
    admitted,
    removedAt,
    active,
    currentEpoch,
    invites: valid.filter((e): e is Extract<MembershipEntry, { op: "invite" }> => e.op === "invite"),
  };
}
