import {
  aeadOpen,
  aeadSeal,
  b64,
  canonicalBytes,
  canonicalize,
  concat,
  type DeviceKey,
  fromB64,
  genesisPrevInput,
  randomBytes,
  sha256Hex,
  signObject,
  utf8,
  verifyObject,
  XNONCE_LEN,
} from "@strandbox/crypto";
import { hasExactKeys, hashLine, isB64, isHex64, isInt, type LineIssue, parseCanonical, splitLines } from "../jsonl.js";

export const FORMAT_VERSION = 1;

export interface LogLine {
  v: 1;
  epoch: number;
  seq: number;
  prev: string;
  ts: string;
  nonce: string;
  ct: string;
  sig: string;
}
const LOG_KEYS = ["v", "epoch", "seq", "prev", "ts", "nonce", "ct", "sig"] as const;

export const genesisPrev = (kind: "log" | "membership", listId: string, deviceId: string): string =>
  sha256Hex(genesisPrevInput(kind, listId, deviceId));

/** AAD of the payload encryption: binds the ciphertext to the list, device, epoch and seq. */
export const logAad = (listId: string, deviceId: string, epoch: number, seq: number): Uint8Array =>
  concat(utf8("strandbox/v1/log-aad\n"), canonicalBytes({ device: deviceId, epoch, list_id: listId, seq }));

export interface BuildLogLine {
  listId: string;
  device: DeviceKey;
  epoch: number;
  seq: number;
  prev: string;
  ts: string;
  key: Uint8Array;
  payload: Uint8Array;
  nonce?: Uint8Array;
}
/** Builds a signed line. Also returns the canonical text (without "\n"). */
export function buildLogLine(p: BuildLogLine): { line: LogLine; raw: string } {
  const nonce = p.nonce ?? randomBytes(XNONCE_LEN);
  const ct = aeadSeal(p.key, nonce, p.payload, logAad(p.listId, p.device.deviceId, p.epoch, p.seq));
  const line = signObject(
    "log",
    { v: 1 as const, epoch: p.epoch, seq: p.seq, prev: p.prev, ts: p.ts, nonce: b64(nonce), ct: b64(ct) },
    p.device.seed,
  );
  return { line, raw: canonicalize(line) };
}

export function decryptLogLine(line: LogLine, key: Uint8Array, listId: string, deviceId: string): Uint8Array {
  return aeadOpen(key, fromB64(line.nonce), fromB64(line.ct), logAad(listId, deviceId, line.epoch, line.seq));
}

export interface ChainCursor {
  /** Bytes already consumed (valid lines). */
  offset: number;
  lastSeq: number;
  prev: string;
  lastEpoch: number;
}
export const initialCursor = (kind: "log" | "membership", listId: string, deviceId: string): ChainCursor => ({
  offset: 0,
  lastSeq: 0,
  prev: genesisPrev(kind, listId, deviceId),
  lastEpoch: 0,
});

export interface ValidLine<T> {
  index: number;
  raw: string;
  line: T;
  cursorAfter: ChainCursor;
}
export interface ChainResult<T> {
  valid: ValidLine<T>[];
  /** First anomaly: that line and the whole rest of the file are ignored. */
  issue?: LineIssue;
  cursor: ChainCursor;
}

/**
 * Validates a signed log from a cursor: canonical JSON, fields, signature,
 * strictly increasing seq, prev = SHA-256 of the previous line, non-decreasing epoch.
 */
export function validateChain<T extends { seq: number; prev: string; epoch: number }>(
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
      const o = parseCanonical(l.raw);
      line = checkLine(o);
    } catch (e) {
      return { valid, cursor, issue: { line: index, reason: (e as Error).message } };
    }
    if (line.seq <= cursor.lastSeq) return { valid, cursor, issue: { line: index, reason: "seq not strictly increasing" } };
    if (line.prev !== cursor.prev) return { valid, cursor, issue: { line: index, reason: "prev mismatch" } };
    if (line.epoch < cursor.lastEpoch) return { valid, cursor, issue: { line: index, reason: "decreasing epoch" } };
    cursor = { offset: l.end, lastSeq: line.seq, prev: hashLine(l.raw), lastEpoch: line.epoch };
    valid.push({ index, raw: l.raw, line, cursorAfter: cursor });
  }
  if (incomplete) return { valid, cursor, issue: { line: index + 1, reason: "incomplete last line" } };
  return { valid, cursor };
}

export function checkLogLine(o: Record<string, unknown>, devicePub: Uint8Array): LogLine {
  if (!hasExactKeys(o, LOG_KEYS)) throw new Error("unexpected fields");
  if (o.v !== FORMAT_VERSION) throw new Error("unknown line version");
  if (!isInt(o.epoch, 1) || !isInt(o.seq, 1)) throw new Error("invalid epoch/seq");
  if (!isHex64(o.prev)) throw new Error("invalid prev");
  if (typeof o.ts !== "string") throw new Error("invalid ts");
  if (!isB64(o.nonce, XNONCE_LEN) || !isB64(o.ct)) throw new Error("invalid nonce/ct");
  if (!verifyObject("log", o, devicePub)) throw new Error("invalid signature");
  return o as unknown as LogLine;
}

export const validateLogFile = (bytes: Uint8Array, from: ChainCursor, devicePub: Uint8Array): ChainResult<LogLine> =>
  validateChain(bytes, from, (o) => checkLogLine(o, devicePub));
