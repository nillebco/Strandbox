import canonicalizeLib from "canonicalize";
import { utf8 } from "./encoding.js";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function check(v: unknown, path: string): void {
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") {
    // The format only uses safe integers: this rules out any float serialization divergence.
    if (!Number.isSafeInteger(v)) throw new Error(`JCS: non-integer number not allowed at ${path}`);
    return;
  }
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) check(x, `${path}[${i}]`);
    return;
  }
  if (typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined) throw new Error(`JCS: undefined not allowed at ${path}.${k}`);
      check(x, `${path}.${k}`);
    }
    return;
  }
  throw new Error(`JCS: unsupported type at ${path}`);
}

/** RFC 8785 (JCS) canonicalization, restricted to safe integers. */
export function canonicalize(v: unknown): string {
  check(v, "$");
  const s = canonicalizeLib(v);
  if (s === undefined) throw new Error("JCS: value is not serializable");
  return s;
}
export const canonicalBytes = (v: unknown): Uint8Array => utf8(canonicalize(v));
