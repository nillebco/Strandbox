import { canonicalize, fromB64, fromUtf8, sha256Hex, utf8 } from "@strandbox/crypto";

export interface LineIssue {
  line: number;
  reason: string;
}

/** Splits a JSONL file. Every line ends with "\n"; a trailing remainder without "\n" is reported. */
export function splitLines(bytes: Uint8Array, offset = 0): { lines: { raw: string; start: number; end: number }[]; incomplete: boolean } {
  const lines: { raw: string; start: number; end: number }[] = [];
  let start = offset;
  for (let i = offset; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      lines.push({ raw: fromUtf8(bytes.subarray(start, i)), start, end: i + 1 });
      start = i + 1;
    }
  }
  return { lines, incomplete: start < bytes.length };
}

export const hashLine = (raw: string): string => sha256Hex(utf8(raw));

export function isB64(s: unknown, len?: number): s is string {
  if (typeof s !== "string") return false;
  try {
    const b = fromB64(s);
    return len === undefined || b.length === len;
  } catch {
    return false;
  }
}

export const isInt = (x: unknown, min = 0): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= min;
export const isHex64 = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);

export function parseCanonical(raw: string): Record<string, unknown> {
  const obj = JSON.parse(raw) as unknown;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Error("JSON object expected");
  if (canonicalize(obj) !== raw) throw new Error("non-canonical line (JCS)");
  return obj as Record<string, unknown>;
}

export const hasExactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every((x) => Object.hasOwn(o, x));
};
