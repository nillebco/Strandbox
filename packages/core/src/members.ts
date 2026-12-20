import {
  aeadOpen,
  aeadSeal,
  b64,
  type DeviceKey,
  deviceIdFromPub,
  fromB64,
  fromUtf8,
  type MemberIdentity,
  memberIdFromPub,
  randomBytes,
  signObject,
  utf8,
  verifyObject,
  XNONCE_LEN,
} from "@strandbox/crypto";
import { isB64, isInt } from "./jsonl.js";

export interface MemberAccount {
  provider: string;
  account_id: string;
  email: string;
}
export interface MemberDevice {
  device_id: string;
  ed25519_pub: string;
  added: string;
}
export interface MemberDoc {
  v: 1;
  accounts: MemberAccount[];
  age_recipient: string;
  ed25519_pub: string;
  devices: MemberDevice[];
  sig: string;
}

export function buildMemberDoc(id: MemberIdentity, accounts: MemberAccount[], devices: MemberDevice[]): MemberDoc {
  return signObject("member", { v: 1 as const, accounts, age_recipient: id.ageRecipient, ed25519_pub: b64(id.edPub), devices }, id.edSeed);
}
export const deviceEntry = (d: DeviceKey, added: string): MemberDevice => ({ device_id: d.deviceId, ed25519_pub: b64(d.pub), added });

/** Validates a members/<id>.json document; throws an explicit error otherwise. */
export function validateMemberDoc(o: unknown, expectedId: string): MemberDoc {
  if (typeof o !== "object" || o === null) throw new Error("object expected");
  const d = o as Record<string, unknown>;
  if (d.v !== 1) throw new Error("unknown version");
  if (!isB64(d.ed25519_pub, 32)) throw new Error("invalid ed25519_pub");
  const pub = fromB64(d.ed25519_pub);
  if (memberIdFromPub(pub) !== expectedId) throw new Error("member-id ≠ hash of the public key");
  if (typeof d.age_recipient !== "string" || !d.age_recipient.startsWith("age1") || d.age_recipient.startsWith("age1pq"))
    throw new Error("invalid age_recipient");
  if (!Array.isArray(d.accounts)) throw new Error("invalid accounts");
  for (const a of d.accounts as unknown[]) {
    const x = a as Record<string, unknown>;
    if (typeof x?.provider !== "string" || typeof x.account_id !== "string" || typeof x.email !== "string")
      throw new Error("invalid account");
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

// ---------------------------------------------------------------- list.json

export interface ManifestApp {
  id: string;
  schema: number;
}
export interface ListManifest {
  v: 1;
  format: "strandbox";
  app: ManifestApp;
  list_id: string;
  creator: string;
  created: string;
  name: { epoch: number; nonce: string; ct: string };
  sig: string;
}
const nameAad = (listId: string) => utf8(`strandbox/v1/list-name\n${listId}`);

export function buildManifest(
  creator: MemberIdentity,
  listId: string,
  created: string,
  name: string,
  key1: Uint8Array,
  app: ManifestApp,
): ListManifest {
  const nonce = randomBytes(XNONCE_LEN);
  return signObject(
    "list",
    {
      v: 1 as const,
      format: "strandbox" as const,
      app: { id: app.id, schema: app.schema },
      list_id: listId,
      creator: creator.memberId,
      created,
      name: { epoch: 1, nonce: b64(nonce), ct: b64(aeadSeal(key1, nonce, utf8(name), nameAad(listId))) },
    },
    creator.edSeed,
  );
}

/** Checks shape and version (refuses an unknown version). The signature is verified separately. */
export function parseManifest(o: unknown): ListManifest {
  const m = o as Record<string, unknown>;
  if (m?.format !== "strandbox") throw new Error("list.json: unknown format");
  if (m.v !== 1) throw new Error(`list.json: unsupported format version (${String(m.v)})`);
  const n = m.name as Record<string, unknown> | undefined;
  const a = m.app as Record<string, unknown> | undefined;
  if (typeof m.list_id !== "string" || typeof m.creator !== "string" || !n || !isInt(n.epoch, 1)) throw new Error("invalid list.json");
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
        : `unsupported schema for "${found.id}" : the list uses schema ${found.schema}, this client handles schema ${expected.schema}`,
    );
    this.name = "UnsupportedAppError";
  }
}
/** Kernel check: refuses a list whose application or schema version is not the client's. */
export function assertAppSupported(m: ListManifest, expected: ManifestApp): void {
  if (m.app.id !== expected.id || m.app.schema !== expected.schema) throw new UnsupportedAppError(m.app, expected);
}
export const verifyManifest = (m: ListManifest, creatorPub: Uint8Array): boolean =>
  verifyObject("list", m as unknown as Record<string, unknown>, creatorPub);
export const decryptListName = (m: ListManifest, key: Uint8Array): string =>
  fromUtf8(aeadOpen(key, fromB64(m.name.nonce), fromB64(m.name.ct), nameAad(m.list_id)));
