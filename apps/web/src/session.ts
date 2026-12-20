/**
 * One open list: the engine, its Drive adapter, a serial queue (the engine is not re-entrant) and change polling.
 */
import { type AccountRef, type FolderRef, ListEngine, type Me, type SyncReport, UnsupportedAppError } from "@strandbox/core";
import type { GDriveAdapter } from "@strandbox/storage-gdrive";
import { TASKS_APP } from "@strandbox/tasks";
import type * as Y from "yjs";
import { IdbStore, kv } from "./idb.js";

export interface KnownList {
  folderId: string;
  listId: string;
  name: string;
  accountId: string;
}

export const knownLists = async (): Promise<KnownList[]> => (await kv.get<KnownList[]>("lists")) ?? [];
export async function rememberList(l: KnownList): Promise<void> {
  const all = (await knownLists()).filter((x) => x.folderId !== l.folderId);
  await kv.put("lists", [...all, l]);
}
export async function forgetList(folderId: string): Promise<void> {
  await kv.put(
    "lists",
    (await knownLists()).filter((x) => x.folderId !== folderId),
  );
}

export const POLL_MS = 5000;

export class ListSession {
  report: SyncReport | null = null;
  access: AccountRef[] | null = null;
  lastSync: Date | null = null;
  error: string | null = null;
  busy = false;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<() => void>();

  private constructor(
    readonly engine: ListEngine,
    readonly adapter: GDriveAdapter,
  ) {}

  static async create(adapter: GDriveAdapter, me: Me, name: string): Promise<ListSession> {
    // the folder id is only known after creation: the local store is keyed by a fresh prefix, then remembered
    const tmp = `store/new-${Date.now()}/`;
    const engine = await ListEngine.create(adapter, me, TASKS_APP, name, { store: new IdbStore(tmp) });
    const s = new ListSession(engine, adapter);
    await s.copyStore(tmp, `store/${engine.folder.id}/`);
    s.report = await engine.sync();
    s.lastSync = new Date();
    await s.remember();
    return s;
  }

  static async open(adapter: GDriveAdapter, me: Me, folderId: string): Promise<ListSession> {
    const folder: FolderRef = { provider: "gdrive", id: folderId };
    try {
      const engine = await ListEngine.open(adapter, folder, me, TASKS_APP, { store: new IdbStore(`store/${folderId}/`) });
      const s = new ListSession(engine, adapter);
      s.report = await engine.sync();
      s.lastSync = new Date();
      await s.remember();
      return s;
    } catch (e) {
      if (e instanceof UnsupportedAppError) throw new Error(`This folder holds a Strandbox document of another kind (${e.message}).`);
      if (e instanceof Error && /not found: list\.json/.test(e.message)) throw new Error("This folder is not a Strandbox list.");
      throw e;
    }
  }

  private async copyStore(from: string, to: string) {
    for (const k of await kv.keys(from)) {
      await kv.put(to + k.slice(from.length), await kv.get(k));
      await kv.del(k);
    }
  }

  private async remember() {
    let name = "(locked)";
    try {
      name = this.engine.listName();
    } catch {
      // no key yet (not admitted)
    }
    const acct = await this.adapter.account();
    await rememberList({ folderId: this.engine.folder.id, listId: this.engine.listId, name, accountId: acct.accountId });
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

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    for (const l of this.listeners) l();
  }

  /** Runs `fn` after every queued operation; refreshes the report afterwards. */
  run<T>(fn: (e: ListEngine) => Promise<T>): Promise<T> {
    const p = this.queue.then(async () => {
      this.busy = true;
      this.emit();
      try {
        const r = await fn(this.engine);
        this.error = null;
        return r;
      } catch (e) {
        this.error = (e as Error).message;
        throw e;
      } finally {
        this.busy = false;
        this.emit();
      }
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  async sync(opts: { access?: boolean } = {}): Promise<void> {
    await this.run(async (e) => {
      this.report = await e.sync();
      if (opts.access) this.access = await e.checkAccess().catch(() => null);
      this.lastSync = new Date();
      if (this.isMember) await this.remember();
    });
  }

  /** Writes, then syncs (so the report reflects the new state). */
  async act<T>(fn: (e: ListEngine) => Promise<T>): Promise<T> {
    const r = await this.run(fn);
    await this.sync();
    return r;
  }

  /** Polls Drive's change feed every 5 s while the page is visible, and syncs when the list changed. */
  private canPoll: () => boolean = () => true;
  startPolling(canPoll: () => boolean = () => true): void {
    if (this.timer) return;
    this.canPoll = canPoll;
    const tick = async () => {
      // never poll without a valid token: renewing it may open a Google popup, which needs a user gesture
      if (document.visibilityState !== "visible" || this.busy || !this.canPoll()) return;
      try {
        if (await this.adapter.pollChanges(this.engine.folder)) await this.sync();
      } catch (e) {
        this.error = (e as Error).message;
        this.emit();
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), POLL_MS);
    document.addEventListener("visibilitychange", this.onVisible);
  }
  private onVisible = () => {
    if (document.visibilityState === "visible" && this.canPoll()) void this.sync().catch(() => undefined);
  };
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    document.removeEventListener("visibilitychange", this.onVisible);
    this.listeners.clear();
  }
}
