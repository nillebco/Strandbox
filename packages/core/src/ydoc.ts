/**
 * Generic Yjs helpers of the kernel: the kernel knows no application schema.
 * An application declares itself with an AppSpec (id, schema version, Y.Doc roots).
 */
import { canonicalize } from "@strandbox/crypto";
import * as Y from "yjs";

export type RootKind = "map" | "array" | "text";

export interface AppSpec {
  /** Application id, written to list.json (`app.id`). */
  readonly id: string;
  /** Application schema version (`app.schema`). */
  readonly schema: number;
  /** Y.Doc roots owned by the application (excluding `settings`, reserved for the kernel). */
  readonly roots: Readonly<Record<string, RootKind>>;
}

/** Root reserved for the kernel: list name, ntfy server and topic, epoch. */
export const SETTINGS_ROOT = "settings";

export function checkAppSpec(app: AppSpec): void {
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(app.id)) throw new Error("AppSpec: invalid id");
  if (!Number.isSafeInteger(app.schema) || app.schema < 1) throw new Error("AppSpec: invalid schema");
  if (Object.hasOwn(app.roots, SETTINGS_ROOT)) throw new Error(`AppSpec: root "${SETTINGS_ROOT}" is reserved for the kernel`);
}

/** Origin of local transactions (captured for the log). */
export const LOCAL = Symbol("local");
export const REMOTE = Symbol("remote");

export const settingsMap = (doc: Y.Doc): Y.Map<unknown> => doc.getMap(SETTINGS_ROOT);

export function setSettings(doc: Y.Doc, s: Record<string, string | number>): void {
  const m = settingsMap(doc);
  doc.transact(() => {
    for (const [k, v] of Object.entries(s)) if (m.get(k) !== v) m.set(k, v);
  });
}

/** Runs `fn` in a transaction and returns the resulting Yjs update, or null if it is empty. */
export function captureUpdate(doc: Y.Doc, fn: (doc: Y.Doc) => void): Uint8Array | null {
  const parts: Uint8Array[] = [];
  const h = (u: Uint8Array, origin: unknown) => {
    if (origin === LOCAL) parts.push(u);
  };
  doc.on("update", h);
  try {
    doc.transact(() => fn(doc), LOCAL);
  } finally {
    doc.off("update", h);
  }
  if (parts.length === 0) return null;
  return parts.length === 1 ? (parts[0] as Uint8Array) : Y.mergeUpdates(parts);
}

/** Converts a Yjs value to plain JSON (Y.Text → string, Y.Array → list, Y.Map → object). */
export const yToJson = (v: unknown): unknown => {
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Array) return v.toArray().map(yToJson);
  if (v instanceof Y.Map) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of v.entries()) o[k] = yToJson(x);
    return o;
  }
  return v;
};

function root(doc: Y.Doc, name: string, kind: RootKind): unknown {
  if (kind === "map") return doc.getMap(name);
  if (kind === "array") return doc.getArray(name);
  return doc.getText(name);
}

/** Generic JSON view of the document: `settings` + every root declared by the application. */
export function docState(doc: Y.Doc, app: AppSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { [SETTINGS_ROOT]: yToJson(settingsMap(doc)) };
  for (const [name, kind] of Object.entries(app.roots)) out[name] = yToJson(root(doc, name, kind));
  return out;
}

/** JCS serialization of the generic view: byte-identical between TS and Python. */
export const docStateJson = (doc: Y.Doc, app: AppSpec): string => canonicalize(docState(doc, app));
