/** Format v2 logs: generic chain validation, operation lines and checkpoint lines (FORMAT.md § 9). */
import {
  aeadOpen,
  aeadSeal,
  b64,
  canonicalBytes,
  canonicalize,
  concat,
  type DeviceKey,
  fromB64,
  genesisPrevV2,
  keyId,
  randomBytes,
  signObject,
  utf8,
  verifyObject,
  XNONCE_LEN,
} from "@strandbox/crypto";
import { hasExactKeys, hashLine, isB64, isHex64, isInt, type LineIssue, parseCanonical, splitLines } from "./jsonl.js";

export const FORMAT_VERSION = 2;

/** `[seq, line hash]` of the last line of a file as seen by someone; `[0, genesis]` when empty. */
export type Head = [number, string];
export type Heads = Record<string, Head>;

export const isHead = (x: unknown): x is Head => Array.isArray(x) && x.length === 2 && isInt(x[0], 0) && isHex64(x[1]);
export const isHeads = (x: unknown): x is Heads =>
  typeof x === "object" && x !== null && !Array.isArray(x) && Object.entries(x).every(([k, v]) => /^d_[a-z2-7]+$/.test(k) && isHead(v));
/** Is line `seq` of device `device` within the view `heads`? (FORMAT.md § 8.2) */
export const within = (heads: Heads, device: string, seq: number): boolean => seq <= (heads[device]?.[0] ?? 0);

export interface OpLine {
  v: 2;
  t: "op";
  epoch: string;
  kid: string;
  seq: number;
  prev: string;
  ts: string;
  nonce: string;
  ct: string;
  sig: string;
}
export interface CheckpointLine {
  v: 2;
  t: "cp";
  seq: number;
  prev: string;
  ts: string;
  heads: { log: Heads; membership: Heads };
  sig: string;
}
export type LogLine = OpLine | CheckpointLine;
const OP_KEYS = ["v", "t", "epoch", "kid", "seq", "prev", "ts", "nonce", "ct", "sig"] as const;
const CP_KEYS = ["v", "t", "seq", "prev", "ts", "heads", "sig"] as const;

export const genesisPrev = genesisPrevV2;

export const logAad = (listId: string, deviceId: string, epoch: string, kid: string, seq: number): Uint8Array =>
  concat(utf8("strandbox/v2/log-aad\n"), canonicalBytes({ device: deviceId, epoch, kid, list_id: listId, seq }));

export interface BuildOpLine {
  listId: string;
  device: DeviceKey;
  epoch: string;
  seq: number;
  prev: string;
  ts: string;
  key: Uint8Array;
  payload: Uint8Array;
  nonce?: Uint8Array;
}
/** Builds a signed operation line; returns its canonical text (without "\n"). */
export function buildOpLine(p: BuildOpLine): string {
  const nonce = p.nonce ?? randomBytes(XNONCE_LEN);
  const kid = keyId(p.key);
  const ct = aeadSeal(p.key, nonce, p.payload, logAad(p.listId, p.device.deviceId, p.epoch, kid, p.seq));
  return canonicalize(
    signObject(
      "log",
      { v: 2, t: "op", epoch: p.epoch, kid, seq: p.seq, prev: p.prev, ts: p.ts, nonce: b64(nonce), ct: b64(ct) },
      p.device.seed,
      2,
    ),
  );
}
export function buildCheckpointLine(p: {
  device: DeviceKey;
  seq: number;
  prev: string;
  ts: string;
  heads: { log: Heads; membership: Heads };
}): string {
  return canonicalize(signObject("log", { v: 2, t: "cp", seq: p.seq, prev: p.prev, ts: p.ts, heads: p.heads }, p.device.seed, 2));
}
export function decryptOpLine(line: OpLine, key: Uint8Array, listId: string, deviceId: string): Uint8Array {
  return aeadOpen(key, fromB64(line.nonce), fromB64(line.ct), logAad(listId, deviceId, line.epoch, line.kid, line.seq));
}

export interface ChainCursor {
  /** Bytes already consumed (valid lines). */
  offset: number;
  lastSeq: number;
  prev: string;
}
export const initialCursor = (kind: "log" | "membership", listId: string, deviceId: string): ChainCursor => ({
  offset: 0,
  lastSeq: 0,
  prev: genesisPrev(kind, listId, deviceId),
});

export interface ValidLine<T> {
  index: number;
  raw: string;
  /** Line hash (= `prev` of the next line). */
  hash: string;
  line: T;
  end: number;
}
export interface ChainResult<T> {
  valid: ValidLine<T>[];
  /** First anomaly: that line and the whole rest of the file are ignored. */
  issue?: LineIssue;
  cursor: ChainCursor;
}

/** Validates a signed JSONL chain from a cursor: canonical JSON, fields, signature, strictly increasing seq, prev. */
export function validateChain<T extends { seq: number; prev: string }>(
  bytes: Uint8Array,
  from: ChainCursor,
  checkLine: (o: Record<string, unknown>) => T,
): ChainResult<T> {
  const valid: ValidLine<T>[] = [];
  let cursor = { ...from };
  if (bytes.length < from.offset) return { valid, cursor, issue: { line: 0, reason: "file truncated" } };
  const { lines, incomplete } = splitLines(bytes, from.offset);
  let index = 0;
  for (const l of lines) {
    index++;
    let line: T;
    try {
      line = checkLine(parseCanonical(l.raw));
    } catch (e) {
      return { valid, cursor, issue: { line: index, reason: (e as Error).message } };
    }
    if (line.seq <= cursor.lastSeq) return { valid, cursor, issue: { line: index, reason: "seq not strictly increasing" } };
    if (line.prev !== cursor.prev) return { valid, cursor, issue: { line: index, reason: "prev mismatch" } };
    const hash = hashLine(l.raw);
    cursor = { offset: l.end, lastSeq: line.seq, prev: hash };
    valid.push({ index, raw: l.raw, hash, line, end: l.end });
  }
  if (incomplete) return { valid, cursor, issue: { line: index + 1, reason: "incomplete last line" } };
  return { valid, cursor };
}

export function checkLogLine(o: Record<string, unknown>, devicePub: Uint8Array): LogLine {
  if (o.v !== FORMAT_VERSION) throw new Error("unknown line version");
  if (!isInt(o.seq, 1)) throw new Error("invalid seq");
  if (!isHex64(o.prev)) throw new Error("invalid prev");
  if (typeof o.ts !== "string") throw new Error("invalid ts");
  if (o.t === "op") {
    if (!hasExactKeys(o, OP_KEYS)) throw new Error("unexpected fields");
    if (typeof o.epoch !== "string" || typeof o.kid !== "string") throw new Error("invalid epoch/kid");
    if (!isB64(o.nonce, XNONCE_LEN) || !isB64(o.ct)) throw new Error("invalid nonce/ct");
  } else if (o.t === "cp") {
    if (!hasExactKeys(o, CP_KEYS)) throw new Error("unexpected fields");
    const h = o.heads as Record<string, unknown> | null;
    if (typeof h !== "object" || h === null || !hasExactKeys(h, ["log", "membership"]) || !isHeads(h.log) || !isHeads(h.membership))
      throw new Error("invalid heads");
  } else throw new Error("unknown line type");
  if (!verifyObject("log", o, devicePub, 2)) throw new Error("invalid signature");
  return o as unknown as LogLine;
}

export const validateLogFile = (bytes: Uint8Array, from: ChainCursor, devicePub: Uint8Array): ChainResult<LogLine> =>
  validateChain(bytes, from, (o) => checkLogLine(o, devicePub));
