import {
  aeadOpen,
  aeadSeal,
  b64,
  type DeviceKey,
  deviceIdFromPub,
  emailDigest,
  fromB64,
  fromUtf8,
  keyId,
  type MemberIdentity,
  memberIdFromPub,
  randomBytes,
  signObject,
  utf8,
  verifyObject,
  XNONCE_LEN,
} from "@strandbox/crypto";
import { hasExactKeys, isB64, isInt } from "./jsonl.js";

/** Version 1 account (v2 mode, archives): the email in clear. */
export interface MemberAccountV1 {
  provider: string;
  account_id: string;
  email: string;
}
/** Version 2 account (v3 mode): the per-list email digest (FORMAT.md § 6). */
export interface MemberAccountV2 {
  provider: string;
  account_id: string;
  email_h: string;
}
export type MemberAccount = MemberAccountV1 | MemberAccountV2;
export interface MemberDevice {
  device_id: string;
  ed25519_pub: string;
  added: string;
}
export interface MemberDoc {
  v: 1 | 2;
  accounts: MemberAccount[];
  age_recipient: string;
  ed25519_pub: string;
  devices: MemberDevice[];
  sig: string;
}

/** Builds a member document: version 2 (digests) when `v` is 2, version 1 (v2 mode only) otherwise. */
export function buildMemberDoc(id: MemberIdentity, accounts: MemberAccount[], devices: MemberDevice[], v: 1 | 2 = 2): MemberDoc {
  return signObject("member", { v, accounts, age_recipient: id.ageRecipient, ed25519_pub: b64(id.edPub), devices }, id.edSeed);
}
/** A declared account in version 2 form: the email (if any) replaced by its digest. */
export const digestAccount = (listId: string, a: MemberAccount): MemberAccountV2 => ({
  provider: a.provider,
  account_id: a.account_id,
  email_h: "email_h" in a ? a.email_h : emailDigest(listId, a.email),
});
export const deviceEntry = (d: DeviceKey, added: string): MemberDevice => ({ device_id: d.deviceId, ed25519_pub: b64(d.pub), added });

/**
 * An age X25519 recipient: "age1" + 58 bech32 characters. The bech32 alphabet has no "1", so other
 * recipient kinds (whose prefix contains a second "1", e.g. "age1pq1…") never match.
 */
const AGE_X25519_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;

/** Validates a members/<id>.json document; throws an explicit error otherwise. */
export function validateMemberDoc(o: unknown, expectedId: string): MemberDoc {
  if (typeof o !== "object" || o === null) throw new Error("object expected");
  const d = o as Record<string, unknown>;
  if (d.v !== 1 && d.v !== 2) throw new Error("unknown version");
  if (!isB64(d.ed25519_pub, 32)) throw new Error("invalid ed25519_pub");
  const pub = fromB64(d.ed25519_pub);
  if (memberIdFromPub(pub) !== expectedId) throw new Error("member-id ≠ hash of the public key");
  if (typeof d.age_recipient !== "string" || !AGE_X25519_RECIPIENT.test(d.age_recipient)) throw new Error("invalid age_recipient");
  if (!Array.isArray(d.accounts)) throw new Error("invalid accounts");
  for (const a of d.accounts as unknown[]) {
    const x = a as Record<string, unknown>;
    const ok =
      d.v === 1 ? typeof x?.email === "string" : hasExactKeys(x ?? {}, ["account_id", "email_h", "provider"]) && isB64(x.email_h, 32);
    if (!ok || typeof x?.provider !== "string" || typeof x.account_id !== "string") throw new Error("invalid account");
  }
  if (!Array.isArray(d.devices)) throw new Error("invalid devices");
  for (const dv of d.devices as unknown[]) {
    const x = dv as Record<string, unknown>;
    if (!isB64(x?.ed25519_pub, 32) || typeof x.added !== "string") throw new Error("invalid device");
    if (deviceIdFromPub(fromB64(x.ed25519_pub)) !== x.device_id) throw new Error("device_id ≠ hash of the public key");
  }
  if (!verifyObject("member", d, pub)) throw new Error("invalid signature");
  return d as unknown as MemberDoc;
}

// ---------------------------------------------------------------- list.json (format v2)

export interface ManifestApp {
  id: string;
  schema: number;
}
export interface ListManifest {
  v: 2 | 3;
  format: "strandbox";
  app: ManifestApp;
  list_id: string;
  creator: string;
  created: string;
  name: { kid: string; nonce: string; ct: string };
  sig: string;
}
const nameAad = (listId: string) => utf8(`strandbox/v2/list-name\n${listId}`);

/** `key` is a key of the genesis epoch. */
export function buildManifest(
  creator: MemberIdentity,
  listId: string,
  created: string,
  name: string,
  key: Uint8Array,
  app: ManifestApp,
  nonce: Uint8Array = randomBytes(XNONCE_LEN),
  v: 2 | 3 = 3,
): ListManifest {
  return signObject(
    "list",
    {
      v,
      format: "strandbox" as const,
      app: { id: app.id, schema: app.schema },
      list_id: listId,
      creator: creator.memberId,
      created,
      name: { kid: keyId(key), nonce: b64(nonce), ct: b64(aeadSeal(key, nonce, utf8(name), nameAad(listId))) },
    },
    creator.edSeed,
    2,
  );
}

/** Format version of a list.json, or an error if it is not a Strandbox manifest. */
export function manifestVersion(o: unknown): number {
  const m = o as Record<string, unknown> | null;
  if (typeof m !== "object" || m === null || m.format !== "strandbox") throw new Error("list.json: unknown format");
  if (m.v !== 1 && m.v !== 2 && m.v !== 3) throw new Error(`list.json: unsupported format version (${String(m.v)})`);
  return m.v;
}

/** Checks shape and version (v2 and v3; v1 lists go through the read-only v1 reader). The signature is verified separately. */
export function parseManifest(o: unknown): ListManifest {
  const v = manifestVersion(o);
  if (v === 1) throw new Error(`list.json: format version ${v} is read-only, open it with the v1 reader`);
  const m = o as Record<string, unknown>;
  const n = m.name as Record<string, unknown> | undefined;
  const a = m.app as Record<string, unknown> | undefined;
  if (typeof m.list_id !== "string" || typeof m.creator !== "string" || !n || typeof n.kid !== "string")
    throw new Error("invalid list.json");
  if (!a || typeof a.id !== "string" || !isInt(a.schema, 1)) throw new Error("list.json: invalid app field");
  return m as unknown as ListManifest;
}

export class UnsupportedAppError extends Error {
  constructor(
    readonly found: ManifestApp,
    readonly expected: ManifestApp,
  ) {
    super(
      found.id !== expected.id
        ? `unknown application: the list is of type "${found.id}", this client handles "${expected.id}"`
        : `unsupported schema for "${found.id}": the list uses schema ${found.schema}, this client handles schema ${expected.schema}`,
    );
    this.name = "UnsupportedAppError";
  }
}
/** Kernel check: refuses a list whose application or schema version is not the client's. */
export function assertAppSupported(m: { app: ManifestApp }, expected: ManifestApp): void {
  if (m.app.id !== expected.id || m.app.schema !== expected.schema) throw new UnsupportedAppError(m.app, expected);
}
export const verifyManifest = (m: ListManifest, creatorPub: Uint8Array): boolean =>
  verifyObject("list", m as unknown as Record<string, unknown>, creatorPub, 2);
export const decryptListName = (m: ListManifest, key: Uint8Array): string =>
  fromUtf8(aeadOpen(key, fromB64(m.name.nonce), fromB64(m.name.ct), nameAad(m.list_id)));
