/**
 * One open list, offline-first (docs/proposals/0004): the engine opens from the sealed local store when it can,
 * writes are applied locally at once (deferred writes) and flushed in the background, network actions go through
 * a serial queue, and Drive's change feed is polled while the page is visible.
 */
import {
  type AccountRef,
  type FolderRef,
  ListEngine,
  type Me,
  StorageAccessError,
  StorageNotFoundError,
  type SyncReport,
  settingsMap,
  UnsupportedAppError,
} from "@strandbox/core";
import type { GDriveAdapter } from "@strandbox/storage-gdrive";
import { TASKS_APP } from "@strandbox/tasks";
import type * as Y from "yjs";
import { isNetworkError } from "./errors.js";
import { kv } from "./idb.js";
import type { SealedStore, Vault } from "./sealed.js";

export interface KnownList {
  folderId: string;
  listId: string;
  name: string;
  accountId: string;
}

/** The list index holds decrypted list names: it lives in the sealed vault. Lists remembered in clear by an earlier version are moved in. */
export async function knownLists(vault: Vault): Promise<KnownList[]> {
  const legacy = await kv.get<KnownList[]>("lists");
  if (legacy) {
    const cur = (await vault.get<KnownList[]>("lists")) ?? [];
    await vault.put("lists", [...cur, ...legacy.filter((l) => !cur.some((c) => c.folderId === l.folderId))]);
    await kv.del("lists");
  }
  return (await vault.get<KnownList[]>("lists")) ?? [];
}
export async function rememberList(vault: Vault, l: KnownList): Promise<void> {
  const all = (await knownLists(vault)).filter((x) => x.folderId !== l.folderId);
  await vault.put("lists", [...all, l]);
}

/** Local copies of signed lines written in clear by an earlier version (`store/<folder>/raw/...`): sealed, then deleted. */
async function importLegacyStore(folderId: string, to: SealedStore): Promise<void> {
  const prefix = `store/${folderId}/`;
  for (const k of await kv.keys(prefix)) {
    const v = await kv.get<Uint8Array>(k);
    if (v && !(await to.get(k.slice(prefix.length)))) await to.put(k.slice(prefix.length), new Uint8Array(v));
    await kv.del(k);
  }
}

export const POLL_MS = 5000;
/**
 * Under `drive.file`, whether `changes.list` reports the files other members create in a picked folder is
 * undocumented (proposal 0008, V6d): without full `drive`, a full sync also runs this often while the page is visible.
 */
export const FALLBACK_SYNC_MS = 30_000;

/** A full sync is due regardless of the change feed: the token is narrowed and the last sync is old enough. */
export function fallbackSyncDue(fullDrive: boolean, lastSync: number | null, now: number): boolean {
  return !fullDrive && (lastSync === null || now - lastSync >= FALLBACK_SYNC_MS);
}

/** Drive refuses the list folder itself: under drive.file, a folder this app never created nor was given in the Picker. */
export function isFolderUnreachable(e: unknown, folderId: string): boolean {
  return (e instanceof StorageNotFoundError && e.message === `not found: ${folderId}`) || e instanceof StorageAccessError;
}
const listPrefix = (folderId: string) => `list/${folderId}/`;

export interface SessionEnv {
  /** A valid Google token is available (never ask for one without a user gesture: it may open a popup). */
  canSync: () => boolean;
  /** The browser believes it is online. */
  online: () => boolean;
  /** The Google token has the full `drive` scope (default true: no fallback sync). */
  fullDrive?: () => boolean;
}

export class ListSession {
  report: SyncReport | null = null;
  access: AccountRef[] | null = null;
  lastSync: Date | null = null;
  error: string | null = null;
  busy = false;
  /** The last network attempt failed for lack of a network. */
  netDown = false;
  /** Drive refused the list folder (404/403): the user can grant access through the Picker (proposal 0008). */
  noAccess = false;
  /** Members this client admitted automatically (invited, and Drive attests account and address, FORMAT.md § 8.5). */
  autoAdmitted: { memberId: string; email: string }[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<() => void>();
  private stopped = false;

  private constructor(
    readonly engine: ListEngine,
    readonly adapter: GDriveAdapter,
    private readonly vault: Vault,
    private readonly env: SessionEnv,
  ) {
    this.report = engine.report();
  }

  /** Creates a list on Drive; the first lines are flushed in the background. */
  static async create(adapter: GDriveAdapter, me: Me, vault: Vault, env: SessionEnv, name: string): Promise<ListSession> {
    // the folder id is only known after creation: the local store starts under a temporary prefix
    const tmp = vault.store(`new-${Date.now()}/`);
    const engine = await ListEngine.create(adapter, me, TASKS_APP, name, { store: tmp, deferWrites: true });
    await tmp.moveTo(listPrefix(engine.folder.id));
    const s = new ListSession(await ListSession.reopen(engine, adapter, me, vault), adapter, vault, env);
    await s.remember();
    return s;
  }

  /** The engine of a new list, reopened on its final store prefix (no network). */
  private static async reopen(engine: ListEngine, adapter: GDriveAdapter, me: Me, vault: Vault): Promise<ListEngine> {
    const e = await ListEngine.openLocal(adapter, engine.folder, me, TASKS_APP, {
      store: vault.store(listPrefix(engine.folder.id)),
      deferWrites: true,
    });
    if (!e) throw new Error("the new list could not be reopened from the local store");
    return e;
  }

  /** Opens from the local store, with no network; null if this device has no copy of the list yet. */
  static async openLocal(adapter: GDriveAdapter, me: Me, vault: Vault, env: SessionEnv, folderId: string): Promise<ListSession | null> {
    const store = vault.store(listPrefix(folderId));
    await importLegacyStore(folderId, store);
    const folder: FolderRef = { provider: "gdrive", id: folderId };
    const engine = await ListEngine.openLocal(adapter, folder, me, TASKS_APP, { store, deferWrites: true, autoUpgrade: true });
    return engine ? new ListSession(engine, adapter, vault, env) : null;
  }

  /** Opens from Drive (first open on this device). */
  static async open(adapter: GDriveAdapter, me: Me, vault: Vault, env: SessionEnv, folderId: string): Promise<ListSession> {
    const store = vault.store(listPrefix(folderId));
    await importLegacyStore(folderId, store);
    const folder: FolderRef = { provider: "gdrive", id: folderId };
    try {
      // autoUpgrade: the owner's sync removes the email addresses of a v2 list from Drive (docs/proposals/0006)
      const engine = await ListEngine.open(adapter, folder, me, TASKS_APP, { store, deferWrites: true, autoUpgrade: true });
      const s = new ListSession(engine, adapter, vault, env);
      s.lastSync = new Date();
      await s.remember();
      return s;
    } catch (e) {
      if (e instanceof UnsupportedAppError) throw new Error(`This folder holds a Strandbox document of another kind (${e.message}).`);
      if (e instanceof Error && /not found: list\.json/.test(e.message)) throw new Error("This folder is not a Strandbox list.");
      throw e;
    }
  }

  private renameTried = false;
  /**
   * Once per session: a folder this account owns that still carries an old Strandbox name ("Strandbox – <list name>",
   * "Strandbox list") is renamed `Strandbox · <list code>`, so Drive no longer shows the list name (proposal 0003 § 7).
   * Folder names the user chose are left alone. Best effort: never fails the sync.
   */
  private async renameLegacyFolder() {
    if (this.renameTried) return;
    this.renameTried = true;
    const e = this.engine;
    try {
      const names = [e.listName(), String(settingsMap(e.doc).get("name") ?? "")].filter(Boolean);
      await this.adapter.renameLegacyFolder(e.folder, e.listId, names);
    } catch {
      // not the owner's to rename, no access, offline: the next session tries again
    }
  }

  private async remember() {
    let name = "(locked)";
    try {
      name = this.engine.listName();
    } catch {
      // no key yet (not admitted)
    }
    const accountId = this.engine.memberDoc(this.myId)?.accounts.find((a) => a.provider === "gdrive")?.account_id ?? "";
    await rememberList(this.vault, { folderId: this.engine.folder.id, listId: this.engine.listId, name, accountId });
  }

  get doc(): Y.Doc {
    return this.engine.doc;
  }
  get myId(): string {
    return this.engine.me.identity.memberId;
  }
  get isMember(): boolean {
    return this.report?.active.includes(this.myId) ?? false;
  }
  get pending(): number {
    return this.engine.pendingLines();
  }
  /** Drive can be reached: the browser is online and the last attempt did not fail for lack of a network. */
  get online(): boolean {
    return this.env.online() && !this.netDown;
  }
  /** Whether this device shows the list's completed tasks (a per-viewer convenience, sealed in the vault; default hidden). */
  async showCompleted(): Promise<boolean> {
    try {
      return (await this.vault.get<boolean>(`ui/${this.engine.folder.id}/show-completed`)) === true;
    } catch {
      return false;
    }
  }
  async setShowCompleted(show: boolean): Promise<void> {
    try {
      await this.vault.put(`ui/${this.engine.folder.id}/show-completed`, show);
    } catch {
      // a convenience: not remembering it is harmless
    }
  }

  /** A valid Google session is available (no popup needed). */
  get signedIn(): boolean {
    return this.env.canSync();
  }
  /** Network actions (invite, admission, removal, rotation, transfer, leave) are possible now. */
  get canAct(): boolean {
    return this.online && this.env.canSync();
  }
  /** The status line. */
  get status(): string {
    const n = this.pending;
    if (!this.online) return `Offline — ${n} change${n === 1 ? "" : "s"} waiting`;
    if (!this.env.canSync()) return "Reconnect Google";
    if (this.busy || n > 0) return "Syncing…";
    return this.lastSync ? "Synced" : "Syncing…";
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(): void {
    for (const l of this.listeners) l();
  }

  /** Runs a network action after every queued one. A missing network is not shown as an error: the status line says it. */
  run<T>(fn: (e: ListEngine) => Promise<T>): Promise<T> {
    const p = this.queue.then(async () => {
      this.busy = true;
      this.emit();
      try {
        const r = await fn(this.engine);
        this.error = null;
        this.netDown = false;
        this.noAccess = false;
        return r;
      } catch (e) {
        this.failed(e);
        throw e;
      } finally {
        this.busy = false;
        this.report = this.engine.report();
        this.emit();
      }
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** Records why a network attempt failed: no network, no access to the folder (shown as a card), or an error. */
  private failed(e: unknown) {
    if (isNetworkError(e)) this.netDown = true;
    else if (isFolderUnreachable(e, this.engine.folder.id)) {
      this.noAccess = true;
      this.error = null;
    } else this.error = (e as Error).message;
  }

  async sync(opts: { access?: boolean } = {}): Promise<void> {
    if (!this.env.canSync() || !this.env.online()) return;
    await this.run(async (e) => {
      this.report = await e.sync();
      if (this.isMember && this.report.pending.some((p) => p.admissible)) {
        // automatic admission: an invitation for the address plus Drive's word for both account and address
        const done = await e.admitPending();
        if (done.length) {
          this.autoAdmitted.push(...done.map((memberId) => ({ memberId, email: e.emailOf(memberId) })));
          this.report = await e.sync();
          opts = { ...opts, access: true };
        }
      }
      if (opts.access) this.access = await e.checkAccess().catch(() => null);
      this.lastSync = new Date();
      if (this.isMember) {
        await this.remember();
        await this.renameLegacyFolder();
      }
    });
  }

  /** A local write: applied to the document now, uploaded in the background. Never waits for the network. */
  async write(fn: (doc: Y.Doc) => void): Promise<void> {
    try {
      await this.engine.transact(fn);
      this.error = null;
    } catch (e) {
      this.error = (e as Error).message;
      throw e;
    } finally {
      this.report = this.engine.report();
      this.emit();
    }
    this.flushSoon();
  }

  private feedStarted = false;
  private flushing = false;
  /** Uploads pending lines if Drive can be reached; failures are retried at the next trigger. */
  flushSoon(): void {
    if (this.flushing || this.stopped || !this.env.canSync() || !this.env.online() || this.pending === 0) return;
    this.flushing = true;
    void this.run((e) => e.flush())
      .catch(() => undefined)
      .finally(() => {
        this.flushing = false;
        if (this.pending > 0 && this.online) this.flushSoon(); // lines written during the flush
      });
  }

  /** Syncs now (opened from the local store), then polls Drive's change feed every 5 s while the page is visible. */
  startPolling(): void {
    if (this.timer) return;
    const tick = async () => {
      if (document.visibilityState !== "visible" || this.busy) return;
      // Drive refuses the folder: wait for "Grant access to this list" instead of failing every 5 s
      if (this.noAccess) return;
      this.flushSoon();
      // never poll without a valid token: renewing it may open a Google popup, which needs a user gesture
      if (!this.env.canSync() || !this.env.online()) return;
      try {
        if (!this.feedStarted) {
          // the first call only takes the change feed's start token: sync once after it, so nothing falls in between
          await this.adapter.pollChanges(this.engine.folder);
          this.feedStarted = true;
          await this.sync();
        } else {
          const changed = await this.adapter.pollChanges(this.engine.folder);
          if (changed || fallbackSyncDue(this.env.fullDrive?.() ?? true, this.lastSync?.getTime() ?? null, Date.now())) await this.sync();
        }
        this.netDown = false;
      } catch (e) {
        this.failed(e);
        this.emit();
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), POLL_MS);
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
  }
  private onVisible = () => {
    if (document.visibilityState === "visible") void this.sync().catch(() => undefined);
  };
  private onOnline = () => {
    this.netDown = false;
    this.emit();
    void this.sync().catch(() => undefined);
  };
  private onOffline = () => this.emit();
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    this.listeners.clear();
  }
}
