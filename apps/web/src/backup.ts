/**
 * Backup of identity.enc in the Google account's app data folder, merged with the local copy.
 *
 * Merge rule (identity.enc has no per-wrap timestamp, and adding one would be a format change):
 * - both copies must hold the same identity: the remote bundle must open with this identity's DEK, otherwise the
 *   remote file is never overwritten (DifferentIdentityError);
 * - the bundle (`nonce`, `ct`) of the local copy is kept;
 * - passkey wraps: union by credential id; for a credential present on both sides, this device's wrap wins (it is
 *   the one this device can open, and a wrap just added or replaced here is always local);
 * - a passkey removed on this device during this session is dropped even if the remote copy still has it; a removal
 *   made in an earlier session or on another device can be undone by a copy that still holds the wrap;
 * - the recovery wrap of the local copy is kept (both wrap the same DEK).
 */
import type { AppDataStore } from "@strandbox/core";
import { type IdentityFile, type IdentityWrap, openIdentityWithDek, utf8 } from "@strandbox/crypto";

export const IDENTITY_BACKUP = "identity.enc";

export class DifferentIdentityError extends Error {
  constructor() {
    super(
      "The identity backed up in this Google account is not the one unlocked here, so it was not overwritten. " +
        "Sign in with the Google account of this identity.",
    );
    this.name = "DifferentIdentityError";
  }
}

/** The seed of the bundle, or null when `dek` does not open it. Only compared, never stored or logged. */
function seedOf(file: IdentityFile, dek: Uint8Array): string | null {
  try {
    return openIdentityWithDek(file, dek).ed25519_seed;
  } catch {
    return null;
  }
}

const key = (w: IdentityWrap) => `${w.kind}\n${w.credential_id ?? ""}`;
const sameWraps = (a: IdentityWrap[], b: IdentityWrap[]) => {
  const s = (ws: IdentityWrap[]) =>
    ws
      .map((w) => `${key(w)}\n${w.nonce}\n${w.ct}`)
      .sort()
      .join("\n\n");
  return s(a) === s(b);
};

export interface Merged {
  file: IdentityFile;
  /** The local copy must be replaced by `file`. */
  localChanged: boolean;
  /** The remote copy must be replaced by `file`. */
  remoteChanged: boolean;
}

export function mergeIdentityFiles(local: IdentityFile, remote: IdentityFile, dek: Uint8Array, removed: ReadonlySet<string>): Merged {
  if (remote.v !== local.v || !Array.isArray(remote.wraps)) throw new DifferentIdentityError();
  if (remote.ct !== local.ct || remote.nonce !== local.nonce) {
    const mine = seedOf(local, dek);
    if (!mine || seedOf(remote, dek) !== mine) throw new DifferentIdentityError();
  }
  const prf = (w: IdentityWrap) => w.kind === "prf" && Boolean(w.credential_id) && !removed.has(w.credential_id as string);
  const localPrf = local.wraps.filter(prf);
  const have = new Set(localPrf.map(key));
  const remoteOnly = remote.wraps.filter((w) => prf(w) && !have.has(key(w)));
  const others = local.wraps.filter((w) => w.kind !== "prf");
  const rest = others.length ? others : remote.wraps.filter((w) => w.kind !== "prf");
  const wraps = [...localPrf, ...remoteOnly, ...rest].map((w) => ({ ...w }));
  const file: IdentityFile = { ...local, wraps };
  return {
    file,
    localChanged: !sameWraps(wraps, local.wraps),
    remoteChanged: remote.ct !== local.ct || remote.nonce !== local.nonce || !sameWraps(wraps, remote.wraps),
  };
}

/**
 * Reads the remote copy, merges, writes it back when it differs, and returns the file to keep locally (the input
 * itself when nothing changed). Throws DifferentIdentityError without writing when the remote copy is another identity.
 */
export async function syncIdentityBackup(
  store: AppDataStore,
  local: IdentityFile,
  dek: Uint8Array,
  removed: ReadonlySet<string>,
): Promise<IdentityFile> {
  const bytes = await store.read(IDENTITY_BACKUP);
  let remote: IdentityFile | null = null;
  if (bytes) {
    try {
      remote = JSON.parse(new TextDecoder().decode(bytes)) as IdentityFile;
    } catch {
      throw new DifferentIdentityError();
    }
  }
  if (!remote) {
    await store.write(IDENTITY_BACKUP, utf8(JSON.stringify(local)));
    return local;
  }
  const m = mergeIdentityFiles(local, remote, dek, removed);
  if (m.remoteChanged) await store.write(IDENTITY_BACKUP, utf8(JSON.stringify(m.file)));
  return m.localChanged ? m.file : local;
}
