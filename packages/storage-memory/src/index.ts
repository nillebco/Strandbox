import {
  type AccountRef,
  type AppDataStore,
  type Capabilities,
  type FileMeta,
  type FileRef,
  type FolderRef,
  FULL_CAPABILITIES,
  StorageAccessError,
  type StorageAdapter,
  StorageConflictError,
  StorageExistsError,
  StorageNotFoundError,
  type Unsubscribe,
  type WriteCondition,
} from "@strandbox/core";

export interface MemoryAccount {
  accountId: string;
  email: string;
}
interface StoredFile {
  data: Uint8Array;
  rev: string;
  modifiedBy: AccountRef;
}
interface Folder {
  id: string;
  name: string;
  owner: string;
  /** accountIds with access. */
  access: Set<string>;
  files: Map<string, StoredFile>;
  watchers: Set<() => void>;
}

/**
 * In-memory "cloud" shared by several adapters (one per account). Reproduces what matters for the spec:
 * stable folder ids, per-file rev, modifiedBy attested by the "provider", sharing by email,
 * listAccess, notifications de changement.
 */
export class MemoryCloud {
  private accounts = new Map<string, MemoryAccount>();
  private folders = new Map<string, Folder>();
  private appData = new Map<string, Map<string, Uint8Array>>();
  private revCounter = 0;
  private folderCounter = 0;

  /** `capabilities` lets tests exercise the kernel rules of a weaker storage (e.g. no attestation). */
  addAccount(a: MemoryAccount, capabilities: Capabilities = FULL_CAPABILITIES): MemoryAdapter {
    this.accounts.set(a.accountId, a);
    return new MemoryAdapter(this, a, capabilities);
  }
  accountByEmail(email: string): MemoryAccount | undefined {
    return [...this.accounts.values()].find((a) => a.email.toLowerCase() === email.toLowerCase());
  }
  account(id: string): MemoryAccount | undefined {
    return this.accounts.get(id);
  }

  /** @internal */
  folderFor(ref: FolderRef, who: string): Folder {
    const f = this.folders.get(ref.id);
    if (!f) throw new StorageNotFoundError(ref.id);
    if (!f.access.has(who)) throw new StorageAccessError(`folder ${ref.id}`);
    return f;
  }
  /** @internal */
  newFolder(name: string, owner: string): Folder {
    const id = `mem:${++this.folderCounter}`;
    const f: Folder = { id, name, owner, access: new Set([owner]), files: new Map(), watchers: new Set() };
    this.folders.set(id, f);
    return f;
  }
  /** @internal */
  nextRev(): string {
    return `r${++this.revCounter}`;
  }
  /** @internal */
  appDataFor(accountId: string): Map<string, Uint8Array> {
    let m = this.appData.get(accountId);
    if (!m) {
      m = new Map();
      this.appData.set(accountId, m);
    }
    return m;
  }

  /** Folders an account can access (for pickFolder). */
  foldersOf(accountId: string): FolderRef[] {
    return [...this.folders.values()].filter((f) => f.access.has(accountId)).map((f) => ({ provider: "memory", id: f.id }));
  }

  // ---- out-of-band access for tests (attacker with storage access, export/import) ----

  rawFiles(folderId: string): Map<string, StoredFile> {
    const f = this.folders.get(folderId);
    if (!f) throw new StorageNotFoundError(folderId);
    return f.files;
  }
  /** Writes bytes bypassing every check (simulates tampering at the storage level). */
  tamper(folderId: string, path: string, data: Uint8Array, modifiedBy?: AccountRef): void {
    const files = this.rawFiles(folderId);
    const prev = files.get(path);
    files.set(path, { data, rev: this.nextRev(), modifiedBy: modifiedBy ?? prev?.modifiedBy ?? { accountId: "unknown" } });
  }
  /** Deletes a file bypassing every check (simulates a deletion by anyone with write access). */
  deleteFile(folderId: string, path: string): void {
    this.rawFiles(folderId).delete(path);
  }
  /** Exports a folder (files + modifiedBy + ACL), for interop with the Python agent. */
  exportFolder(folderId: string): { access: AccountRef[]; files: { path: string; data: Uint8Array; modifiedBy: AccountRef }[] } {
    const f = this.folders.get(folderId);
    if (!f) throw new StorageNotFoundError(folderId);
    return {
      access: [...f.access].map((id) => ({ accountId: id, email: this.accounts.get(id)?.email ?? "" })),
      files: [...f.files].map(([path, s]) => ({ path, data: s.data, modifiedBy: s.modifiedBy })),
    };
  }
  /** Creates a folder from a snapshot (owner = first account of the ACL). */
  loadFolder(name: string, snap: { access: AccountRef[]; files: { path: string; data: Uint8Array; modifiedBy: AccountRef }[] }): FolderRef {
    const owner = snap.access[0]?.accountId ?? "unknown";
    const f = this.newFolder(name, owner);
    this.importFolder(f.id, snap);
    return { provider: "memory", id: f.id };
  }
  /**
   * Import: takes the files that differ (new rev) and the ACL from a snapshot. `only` restricts the import to some
   * paths (e.g. the files one client owns, when two clients worked on two copies concurrently); `intersectAccess`
   * keeps only the accounts present on both sides (two concurrent unshares).
   */
  importFolder(
    folderId: string,
    snap: { access: AccountRef[]; files: { path: string; data: Uint8Array; modifiedBy: AccountRef }[] },
    opts: { only?: (path: string, exists: boolean) => boolean; intersectAccess?: boolean } = {},
  ): void {
    const f = this.folders.get(folderId);
    if (!f) throw new StorageNotFoundError(folderId);
    for (const a of snap.access)
      if (!this.accounts.has(a.accountId)) this.accounts.set(a.accountId, { accountId: a.accountId, email: a.email ?? "" });
    const incoming = snap.access.map((a) => a.accountId);
    f.access = new Set(opts.intersectAccess ? incoming.filter((a) => f.access.has(a)) : incoming);
    for (const x of snap.files) {
      const cur = f.files.get(x.path);
      if ((cur && sameBytes(cur.data, x.data)) || (opts.only && !opts.only(x.path, cur !== undefined))) continue;
      f.files.set(x.path, { data: x.data, rev: this.nextRev(), modifiedBy: x.modifiedBy });
    }
    for (const w of f.watchers) w();
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export class MemoryAdapter implements StorageAdapter {
  readonly provider = "memory" as const;
  constructor(
    private readonly cloud: MemoryCloud,
    readonly acct: MemoryAccount,
    readonly capabilities: Capabilities = FULL_CAPABILITIES,
  ) {}

  async account() {
    return { accountId: this.acct.accountId, email: this.acct.email };
  }
  /** In tests: the last folder shared with this account. */
  async pickFolder(): Promise<FolderRef> {
    const all = this.cloud.foldersOf(this.acct.accountId);
    const last = all.at(-1);
    if (!last) throw new StorageNotFoundError("no shared folder");
    return last;
  }
  async createFolder(name: string): Promise<FolderRef> {
    return { provider: "memory", id: this.cloud.newFolder(name, this.acct.accountId).id };
  }
  async list(folder: FolderRef, path: string): Promise<FileMeta[]> {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    const prefix = path === "" ? "" : path.endsWith("/") ? path : `${path}/`;
    return [...f.files]
      .filter(([p]) => p.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([p, s]) => ({
        path: p,
        rev: s.rev,
        size: s.data.length,
        ...(this.capabilities.attestation ? { modifiedBy: { ...s.modifiedBy } } : {}),
      }));
  }
  async read(file: FileRef): Promise<Uint8Array> {
    const f = this.cloud.folderFor(file.folder, this.acct.accountId);
    const s = f.files.get(file.path);
    if (!s) throw new StorageNotFoundError(file.path);
    return s.data.slice();
  }
  async write(folder: FolderRef, path: string, data: Uint8Array, cond?: string | WriteCondition): Promise<FileMeta> {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    const cur = f.files.get(path);
    const ifRev = typeof cond === "string" ? cond : cond && "ifRev" in cond ? cond.ifRev : undefined;
    if (ifRev === undefined) {
      if (cur) throw new StorageExistsError(path);
    } else if (!cur || cur.rev !== ifRev) throw new StorageConflictError(path);
    const s: StoredFile = {
      data: data.slice(),
      rev: this.cloud.nextRev(),
      modifiedBy: { accountId: this.acct.accountId, email: this.acct.email },
    };
    f.files.set(path, s);
    for (const w of f.watchers) w();
    return { path, rev: s.rev, size: data.length, modifiedBy: { ...s.modifiedBy } };
  }
  async remove(folder: FolderRef, path: string, cond?: { ifRev: string }): Promise<void> {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    const cur = f.files.get(path);
    if (!cur) return;
    if (cond && cur.rev !== cond.ifRev) throw new StorageConflictError(path);
    f.files.delete(path);
    for (const w of f.watchers) w();
  }
  async share(folder: FolderRef, email: string): Promise<void> {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    const a = this.cloud.accountByEmail(email);
    if (!a) throw new StorageNotFoundError(`account ${email}`);
    f.access.add(a.accountId);
  }
  async unshare(folder: FolderRef, email: string): Promise<void> {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    const a = this.cloud.accountByEmail(email);
    if (a && a.accountId !== f.owner) f.access.delete(a.accountId);
  }
  watch(folder: FolderRef, onChange: () => void): Unsubscribe | null {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    f.watchers.add(onChange);
    return () => f.watchers.delete(onChange);
  }
  appData(): AppDataStore {
    const m = this.cloud.appDataFor(this.acct.accountId);
    return {
      read: async (name) => m.get(name)?.slice() ?? null,
      write: async (name, data) => {
        m.set(name, data.slice());
      },
    };
  }
  async listAccess(folder: FolderRef): Promise<AccountRef[]> {
    const f = this.cloud.folderFor(folder, this.acct.accountId);
    return [...f.access].map((id) => ({ accountId: id, email: this.cloud.account(id)?.email ?? "" }));
  }
}
