/** Tiny IndexedDB key/value store (one object store), plus the engine's LocalStore on top of it. */
import type { LocalStore } from "@strandbox/core";

const DB = "strandbox";
const STORE = "kv";

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const t = d.transaction(STORE, mode);
        const r = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(r.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

export const kv = {
  get: <T>(key: string) => tx<T | undefined>("readonly", (s) => s.get(key) as IDBRequest<T | undefined>),
  put: (key: string, value: unknown) => tx("readwrite", (s) => s.put(value, key)).then(() => undefined),
  del: (key: string) => tx("readwrite", (s) => s.delete(key)).then(() => undefined),
  keys: (prefix: string) =>
    tx("readonly", (s) => s.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}￿`))).then((ks) => (ks as string[]).sort()),
};

/** Local copy of the signed lines of one list (FORMAT.md § 10.2), kept across reloads. */
export class IdbStore implements LocalStore {
  constructor(private readonly prefix: string) {}
  async get(key: string): Promise<Uint8Array | null> {
    const v = await kv.get<Uint8Array>(this.prefix + key);
    return v ? new Uint8Array(v) : null;
  }
  async put(key: string, data: Uint8Array): Promise<void> {
    await kv.put(this.prefix + key, data.slice());
  }
  async keys(prefix: string): Promise<string[]> {
    return (await kv.keys(this.prefix + prefix)).map((k) => k.slice(this.prefix.length));
  }
}
