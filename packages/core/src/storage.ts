/** Storage interface (spec § Storage adapters). The sync engine knows no provider. */
export type Provider = "dropbox" | "gdrive" | "proton" | "memory" | "local" | "synced";

/** Stable reference to a list folder: a provider id, never a path. */
export interface FolderRef {
  readonly provider: Provider;
  readonly id: string;
}
export interface FileRef {
  readonly folder: FolderRef;
  /** Path relative to the list folder root, "/" separator. */
  readonly path: string;
}
export interface AccountRef {
  accountId: string;
  email?: string;
}
export interface FileMeta {
  path: string;
  rev: string;
  size: number;
  modifiedBy?: AccountRef;
}
export type Unsubscribe = () => void;
export interface AppDataStore {
  read(name: string): Promise<Uint8Array | null>;
  write(name: string, data: Uint8Array): Promise<void>;
}

export type WriteCondition = { createOnly: true } | { ifRev: string };
export const CREATE_ONLY: WriteCondition = { createOnly: true };

/** Local, per-client persistence outside the shared folder (raw signed lines, see FORMAT.md § 10.2). */
export interface LocalStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, data: Uint8Array): Promise<void>;
  keys(prefix: string): Promise<string[]>;
}
export class MemoryStore implements LocalStore {
  private m = new Map<string, Uint8Array>();
  async get(key: string) {
    return this.m.get(key)?.slice() ?? null;
  }
  async put(key: string, data: Uint8Array) {
    this.m.set(key, data.slice());
  }
  async keys(prefix: string) {
    return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

/** What a storage guarantees (FORMAT.md § 10.4). The kernel picks its rules from these, not from a provider name. */
export interface Capabilities {
  /** The storage tells which account last wrote a file (`modifiedBy`). */
  readonly attestation: boolean;
  /** The storage can list who has access, and share / unshare by email. */
  readonly accessList: boolean;
  /** Create-only writes and revision checks are enforced by the storage itself. */
  readonly createOnly: boolean;
}
export const FULL_CAPABILITIES: Capabilities = { attestation: true, accessList: true, createOnly: true };

export interface StorageAdapter {
  readonly provider: Provider;
  readonly capabilities: Capabilities;
  /** Optional: non-format files that look like conflict copies of format files (reported as `conflict copy`). */
  conflictCopies?(folder: FolderRef): Promise<string[]>;
  account(): Promise<{ accountId: string; email: string }>;
  pickFolder(): Promise<FolderRef>;
  /**
   * Creates the folder of a new list. `name` is the list name (secret: an adapter whose folder names others can see
   * must not use it); `hints.listId` is the new list's id (in clear in list.json), e.g. to derive a neutral name.
   */
  createFolder(name: string, hints?: { listId?: string }): Promise<FolderRef>;
  /** Recursively lists files under `path` ("" = root). */
  list(folder: FolderRef, path: string): Promise<FileMeta[]>;
  read(file: FileRef): Promise<Uint8Array>;
  /**
   * Conditional write. `{ createOnly: true }` fails with StorageExistsError if the path exists (write-once files;
   * Dropbox `mode: add` without autorename, Drive create with a precondition). `{ ifRev }` (or a bare rev string)
   * fails with StorageConflictError unless the file currently has that revision. Omitting the condition means create-only.
   */
  write(folder: FolderRef, path: string, data: Uint8Array, cond?: string | WriteCondition): Promise<FileMeta>;
  /**
   * Removes a file from the list folder (FORMAT.md § 8.7): deletes it for good, or, on a storage where only a file's
   * owner may delete it (Google Drive), takes it out of the folder. With `ifRev`, fails with StorageConflictError
   * unless the file currently has that revision. A file that is already gone is not an error.
   */
  remove(folder: FolderRef, path: string, cond?: { ifRev: string }): Promise<void>;
  share(folder: FolderRef, email: string): Promise<void>;
  unshare(folder: FolderRef, email: string): Promise<void>;
  watch(folder: FolderRef, onChange: () => void): Unsubscribe | null;
  appData(): AppDataStore;
  /** Accounts that have access to the folder according to the provider. */
  listAccess(folder: FolderRef): Promise<AccountRef[]>;
}

export class StorageConflictError extends Error {
  constructor(path: string) {
    super(`write conflict (rev) on ${path}`);
    this.name = "StorageConflictError";
  }
}
/** Create-only write on a path that already exists. */
export class StorageExistsError extends StorageConflictError {
  constructor(path: string) {
    super(path);
    this.message = `already exists: ${path}`;
    this.name = "StorageExistsError";
  }
}
export class StorageNotFoundError extends Error {
  constructor(path: string) {
    super(`not found: ${path}`);
    this.name = "StorageNotFoundError";
  }
}
export class StorageAccessError extends Error {
  constructor(what: string) {
    super(`access denied: ${what}`);
    this.name = "StorageAccessError";
  }
}
