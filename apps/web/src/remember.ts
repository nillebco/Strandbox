/**
 * "Remember this device" (docs/proposals/0005-persistent-session.md): the DEK of identity.enc, sealed with a
 * non-extractable WebCrypto AES-GCM key generated on this device and stored in IndexedDB as the CryptoKey object itself
 * (structured clone; it is never exported). On load, the stored identity.enc is opened with it, so the identity
 * unlocks with no prompt. WebCrypto is used here for local device-binding only (the approved exception in CLAUDE.md).
 * Nothing secret is logged; nothing decrypted is ever written to localStorage.
 */
import { b64, fromB64, utf8 } from "@strandbox/crypto";
import type { RawKv } from "./sealed.js";

/** Auto-lock after this many days without use. */
export const REMEMBER_MAX_IDLE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = "remember/key";
const SESSION = "remember/session";
const AAD = "strandbox/web/v1/remember\n";

interface StoredSession {
  v: 1;
  memberId: string;
  lastUsed: number;
  iv: Uint8Array;
  ct: Uint8Array;
}

const ab = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

export class RememberedDevice {
  constructor(
    private readonly kv: RawKv,
    private readonly now: () => number = () => Date.now(),
    private readonly maxIdleDays: number = REMEMBER_MAX_IDLE_DAYS,
  ) {}

  /** Seals the DEK under a fresh non-extractable key (replacing any earlier record). */
  async save(memberId: string, dek: Uint8Array): Promise<void> {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: ab(iv), additionalData: ab(utf8(AAD + memberId)) },
        key,
        ab(utf8(JSON.stringify({ dek: b64(dek) }))),
      ),
    );
    await this.kv.put(KEY, key);
    await this.kv.put(SESSION, { v: 1, memberId, lastUsed: this.now(), iv, ct } satisfies StoredSession);
  }

  /** The remembered DEK, or null (no record, idle too long, or it does not open: the record is then removed). */
  async open(): Promise<{ memberId: string; dek: Uint8Array } | null> {
    const [key, s] = await Promise.all([this.kv.get<CryptoKey>(KEY), this.kv.get<StoredSession>(SESSION)]);
    if (!key || !s) {
      if (key || s) await this.clear();
      return null;
    }
    if (s.v !== 1 || this.now() - s.lastUsed > this.maxIdleDays * DAY_MS) {
      await this.clear();
      return null;
    }
    let dek: Uint8Array;
    try {
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: ab(new Uint8Array(s.iv)), additionalData: ab(utf8(AAD + s.memberId)) },
        key,
        ab(new Uint8Array(s.ct)),
      );
      dek = fromB64((JSON.parse(new TextDecoder().decode(pt)) as { dek: string }).dek);
    } catch {
      await this.clear();
      return null;
    }
    await this.kv.put(SESSION, { ...s, lastUsed: this.now() } satisfies StoredSession);
    return { memberId: s.memberId, dek };
  }

  /** Records a use (at most once a day), so the idle limit counts from the last use, not from the last reload. */
  async touch(): Promise<void> {
    const s = await this.kv.get<StoredSession>(SESSION);
    if (s && this.now() - s.lastUsed > DAY_MS) await this.kv.put(SESSION, { ...s, lastUsed: this.now() } satisfies StoredSession);
  }

  async clear(): Promise<void> {
    await this.kv.del(KEY);
    await this.kv.del(SESSION);
  }
}
