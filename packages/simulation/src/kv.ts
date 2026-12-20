/**
 * Minimal second domain, used only by tests: a key/value notebook plus a journal.
 * It proves the kernel is generic (same engine, different schema). Python counterpart: python/tests/kvnotes.py.
 */
import type { AppSpec } from "@strandbox/core";
import type * as Y from "yjs";

export const KV_APP: AppSpec = { id: "kvnotes", schema: 1, roots: { entries: "map", journal: "array" } };

export function kvPut(doc: Y.Doc, key: string, value: string): void {
  const m = doc.getMap<string>("entries");
  if (m.get(key) !== value) m.set(key, value);
}
export function kvRemove(doc: Y.Doc, key: string): void {
  const m = doc.getMap<string>("entries");
  if (m.has(key)) m.delete(key);
}
export function kvAppend(doc: Y.Doc, line: string): void {
  doc.getArray<string>("journal").push([line]);
}
