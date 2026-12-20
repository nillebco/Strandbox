/**
 * Local data at rest, sealed under a key derived from the unlocked identity (docs/proposals/0004):
 * XChaCha20-Poly1305 with a random nonce per write; the AAD binds each value to the member and to its key name, so a
 * value cannot be moved to another key or read under another identity. Only @strandbox/crypto primitives are used.
 */
import type { LocalStore } from "@strandbox/core";
import { aeadOpen, aeadSeal, hkdfSha256, type MemberIdentity, randomBytes, utf8, XNONCE_LEN } from "@strandbox/crypto";

/** The raw key/value backend (IndexedDB in the app, a Map in tests). */
export interface RawKv {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
}

const INFO = "strandbox/web/v1/local-store";

/** Every value of one identity: keys are stored under `sealed/<member-id>/`, values are sealed. */
export class Vault {
  private readonly key: Uint8Array;
  private readonly prefix: string;
  constructor(
    identity: MemberIdentity,
    private readonly kv: RawKv,
  ) {
    this.key = hkdfSha256(identity.edSeed, INFO);
    this.prefix = `sealed/${identity.memberId}/`;
    this.memberId = identity.memberId;
  }
  private readonly memberId: string;
  private aad(name: string) {
    return utf8(`${INFO}\n${this.memberId}\n${name}`);
  }

  async getBytes(name: string): Promise<Uint8Array | null> {
    const v = await this.kv.get<Uint8Array>(this.prefix + name);
    if (!v) return null;
    const b = new Uint8Array(v);
    // a value that does not open (tampered, moved, other identity) is treated as absent; nothing is logged
    try {
      return aeadOpen(this.key, b.subarray(0, XNONCE_LEN), b.subarray(XNONCE_LEN), this.aad(name));
    } catch {
      return null;
    }
  }
  async putBytes(name: string, data: Uint8Array): Promise<void> {
    const nonce = randomBytes(XNONCE_LEN);
    const ct = aeadSeal(this.key, nonce, data, this.aad(name));
    const out = new Uint8Array(XNONCE_LEN + ct.length);
    out.set(nonce);
    out.set(ct, XNONCE_LEN);
    await this.kv.put(this.prefix + name, out);
  }
  async get<T>(name: string): Promise<T | undefined> {
    const b = await this.getBytes(name);
    return b ? (JSON.parse(new TextDecoder().decode(b)) as T) : undefined;
  }
  async put(name: string, value: unknown): Promise<void> {
    await this.putBytes(name, utf8(JSON.stringify(value)));
  }
  async del(name: string): Promise<void> {
    await this.kv.del(this.prefix + name);
  }
  async keys(prefix: string): Promise<string[]> {
    return (await this.kv.keys(this.prefix + prefix)).map((k) => k.slice(this.prefix.length)).sort();
  }
  /** The engine's local store for one list. */
  store(listPrefix: string): SealedStore {
    return new SealedStore(this, listPrefix);
  }
}

export class SealedStore implements LocalStore {
  constructor(
    private readonly vault: Vault,
    private readonly prefix: string,
  ) {}
  get(key: string): Promise<Uint8Array | null> {
    return this.vault.getBytes(this.prefix + key);
  }
  put(key: string, data: Uint8Array): Promise<void> {
    return this.vault.putBytes(this.prefix + key, data);
  }
  async keys(prefix: string): Promise<string[]> {
    return (await this.vault.keys(this.prefix + prefix)).map((k) => k.slice(this.prefix.length));
  }
  /** Moves every entry under another prefix (re-sealed, since the key name is in the AAD). */
  async moveTo(prefix: string): Promise<SealedStore> {
    const to = new SealedStore(this.vault, prefix);
    for (const k of await this.keys("")) {
      const v = await this.get(k);
      if (v) await to.put(k, v);
      await this.vault.del(this.prefix + k);
    }
    return to;
  }
}

/** In-memory RawKv for tests. */
export class MemoryKv implements RawKv {
  readonly m = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.m.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.m.set(key, value);
  }
  async del(key: string) {
    this.m.delete(key);
  }
  async keys(prefix: string) {
    return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}
