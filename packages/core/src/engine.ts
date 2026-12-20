/** Format v2 sync engine (FORMAT.md § 7–10). Generic over the Y.Doc: it never looks inside the application roots. */
import {
  canonicalize,
  type DeviceKey,
  fromB64,
  fromUtf8,
  generateListKey,
  genesisEpochId,
  keyId,
  type MemberIdentity,
  fingerprint as memberFingerprint,
  mergeEpochId,
  newListId,
  newNtfyTopic,
  rotateEpochId,
  unwrapEpochKey,
  utf8,
  wrapEpochKey,
} from "@strandbox/crypto";
import * as Y from "yjs";
import { hashLine } from "./jsonl.js";
import {
  buildCheckpointLine,
  buildOpLine,
  type CheckpointLine,
  decryptOpLine,
  genesisPrev,
  type Heads,
  initialCursor,
  type LogLine,
  type OpLine,
  type ValidLine,
  validateLogFile,
} from "./log.js";
import {
  assertAppSupported,
  buildManifest,
  buildMemberDoc,
  decryptListName,
  deviceEntry,
  type ListManifest,
  type MemberAccount,
  type MemberDoc,
  parseManifest,
  validateMemberDoc,
  verifyManifest,
} from "./members.js";
import {
  buildMembershipEntry,
  type Cutoff,
  computeMembership,
  type EntryMeta,
  type EpochNode,
  type MembershipEntry,
  type MembershipOp,
  type MembershipState,
  validateMembershipFile,
} from "./membership.js";
import {
  type AccountRef,
  CREATE_ONLY,
  type FileMeta,
  type FolderRef,
  type LocalStore,
  MemoryStore,
  type StorageAdapter,
  StorageConflictError,
  StorageExistsError,
} from "./storage.js";
import { type AppSpec, captureUpdate, checkAppSpec, docState, REMOTE, setSettings } from "./ydoc.js";

export const DEFAULT_NTFY = "https://ntfy.sh";
/** A checkpoint is written at least every this many operation lines when any head changed. */
export const CHECKPOINT_EVERY = 16;

export interface Me {
  identity: MemberIdentity;
  device: DeviceKey;
  /** Extra accounts declared in members/<me>.json (other providers). */
  extraAccounts?: MemberAccount[];
}
export interface Issue {
  path: string;
  line?: number;
  reason: string;
}
export interface PendingMember {
  memberId: string;
  admissible: boolean;
  reason: string;
  /** As declared by the member for this provider; not verified on a storage without attestation. */
  email: string;
}
export interface SyncReport {
  /** Current epoch id, or null while several heads await a merge. */
  epoch: string | null;
  heads: string[];
  /** Member id of the current owner. */
  owner: string;
  active: string[];
  issues: Issue[];
  pending: PendingMember[];
  /** Accounts with provider-side access that are not active members; null: access list unavailable for this storage. */
  accessWithoutKey: AccountRef[] | null;
  /** Own files rewritten from the local copy during this sync. */
  repaired: string[];
}
export interface EngineOptions {
  now?: () => string;
  /** Local persistence of the raw signed lines (and, since proposal 0004, of the last known folder); in-memory by default. */
  store?: LocalStore;
  /**
   * Offline-first (docs/proposals/0004): log lines are signed, appended to the local copy and applied to the document
   * at once, and uploaded by `flush()` (also run by `sync()`). Default false: every write is uploaded immediately.
   */
  deferWrites?: boolean;
  /** Maximum number of concurrent downloads during a sync (default 6). */
  concurrency?: number;
}
interface FileView {
  path: string;
  kind: "log" | "membership";
  device: string;
  /** Chain-valid bytes. */
  bytes: Uint8Array;
  lines: ValidLine<LogLine | MembershipEntry>[];
}

const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const enc = (o: unknown) => utf8(`${canonicalize(o)}\n`);
const cat = (a: Uint8Array, b: Uint8Array) => {
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
};
const startsWith = (a: Uint8Array, prefix: Uint8Array) => a.length >= prefix.length && prefix.every((x, i) => a[i] === x);
const RE_FILE = /^(log|membership)\/(d_[a-z2-7]+)\.jsonl$/;
const RE_KEY = /^keys\/(e_[a-z2-7]{32})\/(k_[a-z2-7]{16})\/([a-z2-7]+)\.age$/;
const RE_MEMBER = /^members\/[a-z2-7]+\.json$/;
const EMPTY = new Uint8Array(0);
const NL = 10;
const countLines = (b: Uint8Array) => b.reduce((n, x) => (x === NL ? n + 1 : n), 0);

/** Runs `fn` on every item with at most `n` calls in flight. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, n), items.length) }, worker));
}

/** Local store keys (client-private, not part of the format; proposal 0004). */
const K_MANIFEST = "cache/list.json";
const K_LISTING = "cache/listing";
interface CachedListing {
  listing: FileMeta[];
  conflicts: string[];
}

export class ListEngine {
  private _doc = new Y.Doc();
  manifest!: ListManifest;
  ms!: MembershipState;
  private readonly store: LocalStore;
  private readonly now: () => string;
  private members = new Map<string, { doc: MemberDoc; meta: FileMeta }>();
  private listing: FileMeta[] = [];
  private conflicts: string[] = [];
  private paths = new Set<string>();
  /** Last known storage content of member documents, log and membership files and own key files, by rev. */
  private files = new Map<string, { rev: string; bytes: Uint8Array }>();
  /** Own files: bytes of the local copy known to be on the storage (proposal 0004). */
  private acked = new Map<string, number>();
  /** Own files found truncated, diverged or missing: the next flush rewrites them (FORMAT.md § 10.3). */
  private repairDue = new Set<string>();
  private readonly deferWrites: boolean;
  private readonly concurrency: number;
  /** Serializes the local critical sections (reconciliation, recomputation, appends); network calls run outside. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Effective content of each log/membership file after reconciliation with the local copy. */
  private eff = new Map<string, Uint8Array>();
  private views = new Map<string, FileView>();
  private keys = new Map<string, Map<string, Uint8Array>>();
  private badKeyFiles = new Set<string>();
  private applied = new Set<string>();
  private fetchIssues: Issue[] = [];
  private issues: Issue[] = [];
  private repaired: string[] = [];
  private accessWarnings: AccountRef[] | null = [];

  private constructor(
    readonly adapter: StorageAdapter,
    readonly folder: FolderRef,
    readonly me: Me,
    readonly app: AppSpec,
    opts: EngineOptions,
  ) {
    checkAppSpec(app);
    this.store = opts.store ?? new MemoryStore();
    this.now = opts.now ?? isoNow;
    this.deferWrites = opts.deferWrites ?? false;
    this.concurrency = opts.concurrency ?? 6;
    if (!adapter.capabilities.accessList) this.accessWarnings = null;
  }

  /** The shared document. The object is replaced when the accepted set of lines shrinks (FORMAT.md § 9.3). */
  get doc(): Y.Doc {
    return this._doc;
  }
  get listId(): string {
    return this.manifest.list_id;
  }
  /** Current epoch id, or null while several heads await a merge. */
  get epoch(): string | null {
    return this.ms.current;
  }
  private get myId() {
    return this.me.identity.memberId;
  }
  private ownPath(kind: "log" | "membership") {
    return `${kind}/${this.me.device.deviceId}.jsonl`;
  }
  private node(id: string | null): EpochNode | undefined {
    return id ? this.ms.nodes.get(id) : undefined;
  }

  // ------------------------------------------------------------------ create / open

  static async create(adapter: StorageAdapter, me: Me, app: AppSpec, name: string, opts: EngineOptions = {}): Promise<ListEngine> {
    const folder = await adapter.createFolder(name);
    const e = new ListEngine(adapter, folder, me, app, opts);
    const listId = newListId();
    const genesis = genesisEpochId(listId);
    const key = generateListKey();
    e.manifest = buildManifest(me.identity, listId, e.now(), name, key, app);
    const manifestBytes = enc(e.manifest);
    const keyPath = `keys/${genesis}/${keyId(key)}/${me.identity.memberId}.age`;
    const keyBytes = await wrapEpochKey(me.identity, me.identity, listId, genesis, key);
    await e.store.put(K_MANIFEST, manifestBytes);
    // the folder is new and known to nobody else: the three files are independent, and the listing is what we wrote
    const [manifestMeta, memberMeta, keyMeta] = await Promise.all([
      adapter.write(folder, "list.json", manifestBytes, CREATE_ONLY),
      e.writeOwnMemberDoc(),
      adapter.write(folder, keyPath, keyBytes, CREATE_ONLY).then(async (m) => {
        await e.cacheFile(keyPath, m.rev, keyBytes);
        return m;
      }),
    ]);
    e.keys.set(genesis, new Map([[keyId(key), key]]));
    await e.exclusive(() =>
      e.apply(
        [manifestMeta, memberMeta, keyMeta].map((m) => e.asListed(m)),
        [],
      ),
    );
    await e.saveListing();
    await e.transact((d) => setSettings(d, { name, ntfy_server: DEFAULT_NTFY, ntfy_topic: newNtfyTopic(), epoch: genesis }));
    return e;
  }

  /**
   * Opens an existing v2 list (member or invitee). The invitee writes its members/<id>.json if missing.
   * Refuses (UnsupportedAppError), before any write, if the list's application or schema is not `app`'s.
   * Files already in the local store with an unchanged rev are not downloaded again.
   */
  static async open(adapter: StorageAdapter, folder: FolderRef, me: Me, app: AppSpec, opts: EngineOptions = {}): Promise<ListEngine> {
    const e = new ListEngine(adapter, folder, me, app, opts);
    let manifestBytes = await e.store.get(K_MANIFEST); // list.json is write-once and verified at every sync
    if (!manifestBytes) manifestBytes = await adapter.read({ folder, path: "list.json" });
    e.manifest = parseManifest(JSON.parse(fromUtf8(manifestBytes)));
    assertAppSupported(e.manifest, app);
    await e.store.put(K_MANIFEST, manifestBytes);
    await e.loadCache();
    await e.sync();
    if (!e.hasOwnDevice()) {
      await e.writeOwnMemberDoc();
      await e.sync();
    }
    return e;
  }

  /**
   * Opens a list from the local store only, without a single adapter call (proposal 0004): last known listing,
   * cached files and the local copy, pending own lines included. Returns null if this device holds no complete
   * local copy of the list (never opened here, or not yet a device of the member). Call `sync()` later.
   */
  static async openLocal(
    adapter: StorageAdapter,
    folder: FolderRef,
    me: Me,
    app: AppSpec,
    opts: EngineOptions = {},
  ): Promise<ListEngine | null> {
    const e = new ListEngine(adapter, folder, me, app, opts);
    const manifestBytes = await e.store.get(K_MANIFEST);
    if (!manifestBytes) return null;
    e.manifest = parseManifest(JSON.parse(fromUtf8(manifestBytes)));
    assertAppSupported(e.manifest, app);
    const cached = await e.loadCache();
    if (!cached) return null;
    await e.exclusive(() => e.apply(cached.listing, cached.conflicts));
    return e.hasOwnDevice() ? e : null;
  }

  private hasOwnDevice(): boolean {
    return this.members.get(this.myId)?.doc.devices.some((d) => d.device_id === this.me.device.deviceId) ?? false;
  }

  /** Writes members/<me>.json (adding this device); returns its listing entry. */
  private async writeOwnMemberDoc(): Promise<FileMeta> {
    const acct = await this.adapter.account();
    const existing = this.members.get(this.myId);
    const accounts: MemberAccount[] = [
      { provider: this.adapter.provider, account_id: acct.accountId, email: acct.email },
      ...(this.me.extraAccounts ?? []).filter((a) => a.provider !== this.adapter.provider),
    ];
    const devices = existing ? [...existing.doc.devices] : [];
    if (!devices.some((d) => d.device_id === this.me.device.deviceId)) devices.push(deviceEntry(this.me.device, this.now()));
    const doc = buildMemberDoc(this.me.identity, accounts, devices);
    const path = `members/${this.myId}.json`;
    const bytes = enc(doc);
    const meta = await this.adapter.write(this.folder, path, bytes, existing ? { ifRev: existing.meta.rev } : CREATE_ONLY);
    await this.cacheFile(path, meta.rev, bytes);
    return meta;
  }

  // ------------------------------------------------------------------ local cache (proposal 0004)

  /** Serializes `fn` with the other local critical sections. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async cacheFile(path: string, rev: string, bytes: Uint8Array): Promise<void> {
    this.files.set(path, { rev, bytes });
    await this.store.put(`fc/${path}`, cat(utf8(`${rev}\n`), bytes));
  }

  /** A write result as a listing entry (modifiedBy only where the storage attests it). */
  private asListed(m: FileMeta): FileMeta {
    return this.adapter.capabilities.attestation ? m : { path: m.path, rev: m.rev, size: m.size };
  }

  /** Records a file this client just wrote in the cached listing. */
  private async noteWritten(m: FileMeta): Promise<void> {
    const entry = this.asListed(m);
    this.listing = [...this.listing.filter((x) => x.path !== m.path), entry].sort((a, b) => (a.path < b.path ? -1 : 1));
    this.paths.add(m.path);
    await this.saveListing();
  }

  private async saveListing(): Promise<void> {
    await this.store.put(K_LISTING, utf8(JSON.stringify({ listing: this.listing, conflicts: this.conflicts } satisfies CachedListing)));
  }

  /** Loads the cached listing and the cached files it names; null if anything is missing. */
  private async loadCache(): Promise<CachedListing | null> {
    const raw = await this.store.get(K_LISTING);
    if (!raw) return null;
    const cached = JSON.parse(fromUtf8(raw)) as CachedListing;
    let complete = true;
    for (const m of cached.listing) {
      if (!this.wanted(m.path)) continue;
      const b = await this.store.get(`fc/${m.path}`);
      const nl = b ? b.indexOf(NL) : -1;
      if (!b || nl < 0 || fromUtf8(b.subarray(0, nl)) !== m.rev) {
        complete = false;
        continue;
      }
      this.files.set(m.path, { rev: m.rev, bytes: b.slice(nl + 1) });
    }
    return complete ? cached : null;
  }

  /** Files the engine downloads: member documents, log and membership files, key files addressed to this member. */
  private wanted(path: string): boolean {
    return RE_MEMBER.test(path) || RE_FILE.test(path) || RE_KEY.exec(path)?.[3] === this.myId;
  }

  private async ackedOf(path: string): Promise<number | undefined> {
    if (!this.acked.has(path)) {
      const b = await this.store.get(`acked/${path}`);
      if (b) this.acked.set(path, Number(fromUtf8(b)));
    }
    return this.acked.get(path);
  }
  private async setAcked(path: string, n: number): Promise<void> {
    if (this.acked.get(path) === n) return;
    this.acked.set(path, n);
    await this.store.put(`acked/${path}`, utf8(String(n)));
  }

  /** Number of own lines (log and membership) not known to be on the storage yet. */
  pendingLines(): number {
    let n = 0;
    for (const kind of ["log", "membership"] as const) {
      const path = this.ownPath(kind);
      const l = this.eff.get(path) ?? EMPTY;
      n += countLines(l.subarray(Math.min(l.length, this.acked.get(path) ?? l.length)));
    }
    return n;
  }

  // ------------------------------------------------------------------ sync

  /**
   * Reads the folder (changed files only, in parallel), reconciles it with the local copy, recomputes everything,
   * then flushes own files: pending lines and repairs (FORMAT.md § 10.3).
   */
  async sync(): Promise<SyncReport> {
    const snap = await this.download();
    await this.exclusive(() => this.apply(snap.listing, snap.conflicts));
    await this.flush();
    return this.report();
  }

  /** Network part of a sync: the listing, and every wanted file whose rev changed. Touches only the file cache. */
  private async download(): Promise<CachedListing> {
    const listing = await this.adapter.list(this.folder, "");
    // § 10.4: conflict copies left by a sync client are reported and otherwise ignored
    const conflicts = ((await this.adapter.conflictCopies?.(this.folder)) ?? []).sort();
    const changed = listing.filter((m) => this.wanted(m.path) && this.files.get(m.path)?.rev !== m.rev);
    await pool(changed, this.concurrency, async (m) => {
      await this.cacheFile(m.path, m.rev, await this.adapter.read({ folder: this.folder, path: m.path }));
    });
    return { listing, conflicts };
  }

  /** Local part of a sync (under the lock): members, manifest check, reconciliation with the local copy, recomputation. */
  private async apply(listing: FileMeta[], conflicts: string[]): Promise<void> {
    this.listing = listing;
    this.conflicts = conflicts;
    this.paths = new Set(listing.map((m) => m.path));
    this.loadMembers();
    const creator = this.members.get(this.manifest.creator);
    if (!creator) throw new Error("list.json: creator's member document not found");
    if (!verifyManifest(this.manifest, fromB64(creator.doc.ed25519_pub))) throw new Error("list.json: invalid signature");

    const listed = new Set(listing.map((m) => m.path).filter((p) => RE_FILE.test(p)));
    const local = (await this.store.keys("raw/")).map((k) => k.slice(4));
    const all = [...new Set([...listed, ...local])].sort();
    this.fetchIssues = conflicts.map((path) => ({ path, reason: "conflict copy" }));
    this.repaired = [];
    this.repairDue.clear();
    for (const path of all) {
      if (!listed.has(path)) this.files.delete(path);
      const r = listed.has(path) ? (this.files.get(path)?.bytes ?? null) : null;
      const l = (await this.store.get(`raw/${path}`)) ?? EMPTY;
      const own = (RE_FILE.exec(path) as RegExpExecArray)[2] === this.me.device.deviceId;
      // own files: lines beyond what the storage is known to hold are pending, not truncated (proposal 0004)
      const acked = own ? ((await this.ackedOf(path)) ?? l.length) : l.length;
      let reason: string | null = null;
      if (r === null) reason = l.length && acked > 0 ? "file missing" : null;
      else if (startsWith(r, l)) {
        if (own) await this.setAcked(path, r.length);
      } else if (startsWith(l, r)) {
        if (r.length < acked) reason = "file truncated";
        else if (own) await this.setAcked(path, r.length);
      } else reason = "chain diverged";
      this.eff.set(path, r !== null && startsWith(r, l) ? r : l);
      if (reason === null) continue;
      this.fetchIssues.push({ path, reason });
      if (own) this.repairDue.add(path); // § 10.3: the owner rewrites its own file from its local copy (at the flush)
    }
    await this.saveListing();
    await this.recompute();
  }

  private badMembers = new Map<string, { rev: string; reason: string }>();
  private get memberIssues(): Issue[] {
    return [...this.badMembers].map(([path, b]) => ({ path, reason: b.reason }));
  }

  private loadMembers() {
    const seen = new Set<string>();
    for (const meta of this.listing.filter((m) => RE_MEMBER.test(m.path))) {
      const id = meta.path.slice(8, -5);
      seen.add(meta.path);
      if (this.members.get(id)?.meta.rev === meta.rev || this.badMembers.get(meta.path)?.rev === meta.rev) continue;
      const cached = this.files.get(meta.path);
      if (cached?.rev !== meta.rev) continue; // not downloaded (cannot happen after download())
      try {
        const doc = validateMemberDoc(JSON.parse(fromUtf8(cached.bytes)), id);
        this.members.set(id, { doc, meta });
        this.badMembers.delete(meta.path);
      } catch (e) {
        this.members.delete(id);
        this.badMembers.set(meta.path, { rev: meta.rev, reason: (e as Error).message });
      }
    }
    for (const id of [...this.members.keys()]) if (!seen.has(`members/${id}.json`)) this.members.delete(id);
    for (const path of [...this.badMembers.keys()]) if (!seen.has(path)) this.badMembers.delete(path);
  }

  // ------------------------------------------------------------------ flush (proposal 0004)

  /**
   * Uploads own lines the storage does not hold yet, and rewrites own files found truncated, diverged or missing.
   * Idempotent: each file is uploaded whole, with the revision check against its last known rev; on a conflict the
   * file is read again and nothing is uploaded if it already holds the local copy. Returns the number of lines that
   * reached the storage. With `deferWrites`, runs `maintain()` first when there is something to write.
   */
  async flush(): Promise<number> {
    if (this.deferWrites && this.ms.members.has(this.myId) && (this.pendingLines() > 0 || !this.ms.current)) await this.maintain();
    let n = 0;
    for (const kind of ["membership", "log"] as const) n += await this.flushFile(this.ownPath(kind));
    return n;
  }

  private async flushFile(path: string): Promise<number> {
    const l = (await this.store.get(`raw/${path}`)) ?? EMPTY;
    const known = this.files.get(path);
    // nothing to upload when the storage already holds the whole local copy (extra remote lines, valid or not, are
    // the sync's business: adopted, or reported and ignored)
    if (!l.length || (known && startsWith(known.bytes, l))) return 0;
    let before = known?.bytes ?? EMPTY;
    let meta: FileMeta;
    try {
      meta = await this.adapter.write(this.folder, path, l, known ? { ifRev: known.rev } : CREATE_ONLY);
    } catch (e) {
      if (!(e instanceof StorageConflictError)) throw e;
      // our view of the file is stale: typically an earlier upload landed but its response was lost
      const fresh = (await this.adapter.list(this.folder, path.split("/")[0] as string)).find((m) => m.path === path);
      const r = fresh ? await this.adapter.read({ folder: this.folder, path }) : null;
      if (fresh && r && startsWith(r, l)) {
        await this.cacheFile(path, fresh.rev, r);
        await this.noteWritten(fresh);
        await this.setAcked(path, l.length);
        this.repairDue.delete(path);
        return 0;
      }
      before = r && startsWith(l, r) ? r : EMPTY;
      meta = await this.adapter.write(this.folder, path, l, fresh ? { ifRev: fresh.rev } : CREATE_ONLY);
    }
    await this.cacheFile(path, meta.rev, l);
    await this.noteWritten(meta);
    await this.setAcked(path, Math.max(l.length, this.acked.get(path) ?? 0));
    if (this.repairDue.delete(path)) this.repaired.push(path);
    return countLines(l) - (startsWith(l, before) ? countLines(before) : 0);
  }

  private deviceOwner(deviceId: string): { memberId: string; pub: Uint8Array } | null {
    for (const [memberId, { doc }] of this.members) {
      const d = doc.devices.find((x) => x.device_id === deviceId);
      if (d) return { memberId, pub: fromB64(d.ed25519_pub) };
    }
    return null;
  }

  private async keepLocal(path: string, valid: Uint8Array) {
    const l = (await this.store.get(`raw/${path}`)) ?? EMPTY;
    if (valid.length > l.length) await this.store.put(`raw/${path}`, valid);
  }

  /** Recomputes membership, keys, accepted lines and the document from the effective file contents. No listing. */
  private async recompute(): Promise<void> {
    const issues: Issue[] = [...this.memberIssues, ...this.fetchIssues];
    const views = new Map<string, FileView>();
    const resolve = (by: string) => {
      const m = this.members.get(by);
      return m ? { edPub: fromB64(m.doc.ed25519_pub), deviceIds: new Set(m.doc.devices.map((d) => d.device_id)) } : null;
    };
    const paths = [...this.eff.keys()].sort();
    const metas: EntryMeta[] = [];
    const lineOf = new Map<EntryMeta, number>();
    for (const path of paths) {
      const [, kind, device] = RE_FILE.exec(path) as unknown as [string, "log" | "membership", string];
      if (kind !== "membership") continue;
      const bytes = this.eff.get(path) as Uint8Array;
      const r = validateMembershipFile(bytes, initialCursor("membership", this.listId, device), device, resolve);
      if (r.issue) issues.push({ path, ...r.issue });
      const valid = bytes.subarray(0, r.cursor.offset);
      await this.keepLocal(path, valid);
      views.set(path, { path, kind, device, bytes: valid, lines: r.valid });
      for (const v of r.valid) {
        const meta: EntryMeta = { entry: v.line, device, hash: v.hash };
        metas.push(meta);
        lineOf.set(meta, v.index);
      }
    }
    this.ms = computeMembership(this.listId, this.manifest.creator, metas);
    for (const x of this.ms.rejected)
      issues.push({ path: `membership/${x.meta.device}.jsonl`, line: lineOf.get(x.meta) as number, reason: x.reason });
    await this.loadKeys();

    const accepted: { id: string; payload: Uint8Array }[] = [];
    const checkpoints: CheckpointLine[] = [];
    for (const path of paths) {
      const [, kind, device] = RE_FILE.exec(path) as unknown as [string, "log" | "membership", string];
      if (kind !== "log") continue;
      const owner = this.deviceOwner(device);
      if (!owner) continue; // unknown device: waits for its member document
      const bytes = this.eff.get(path) as Uint8Array;
      const r = validateLogFile(bytes, initialCursor("log", this.listId, device), owner.pub);
      if (r.issue) issues.push({ path, ...r.issue });
      const valid = bytes.subarray(0, r.cursor.offset);
      await this.keepLocal(path, valid);
      views.set(path, { path, kind, device, bytes: valid, lines: r.valid });

      // § 9.3 acceptance
      if (!this.ms.admitted.has(owner.memberId)) continue; // waits for its admission
      const cuts = this.ms.rotations.filter((x) => Object.hasOwn(x.cutoff, owner.memberId));
      const cut = cuts.length ? Math.max(...cuts.map((x) => x.cutoff[owner.memberId]?.[device]?.[0] ?? 0)) : Number.POSITIVE_INFINITY;
      for (const v of r.valid) {
        if (v.line.seq > cut) {
          issues.push({ path, line: v.index, reason: "beyond rotation cutoff" });
          break;
        }
        if (v.line.t === "cp") {
          checkpoints.push(v.line);
          continue;
        }
        const line: OpLine = v.line;
        const node = this.ms.nodes.get(line.epoch);
        if (!node || node.excluded.has(owner.memberId)) break; // waits
        const key = this.keys.get(line.epoch)?.get(line.kid);
        if (!key) break; // waits for the key
        try {
          accepted.push({ id: `${path}#${line.seq}#${v.hash}`, payload: decryptOpLine(line, key, this.listId, device) });
        } catch {
          issues.push({ path, line: v.index, reason: "decryption failed" });
          break;
        }
      }
    }
    this.views = views;

    // The accepted set can shrink (a rotation cutoff read later): rebuild the document then.
    const ids = new Set(accepted.map((a) => a.id));
    if ([...this.applied].some((id) => !ids.has(id))) {
      this._doc = new Y.Doc();
      this.applied.clear();
    }
    for (const a of accepted) {
      if (this.applied.has(a.id)) continue;
      try {
        Y.applyUpdate(this._doc, a.payload, REMOTE);
        this.applied.add(a.id);
      } catch {
        const [path, seq] = a.id.split("#");
        issues.push({ path: path as string, line: Number(seq), reason: "invalid Yjs update" });
      }
    }

    // § 10.2: heads attested by checkpoints prove truncation and divergence.
    for (const cp of checkpoints)
      for (const kind of ["log", "membership"] as const)
        for (const [device, [seq, hash]] of Object.entries(cp.heads[kind]).sort(([a], [b]) => (a < b ? -1 : 1))) {
          const v = views.get(`${kind}/${device}.jsonl`);
          if (seq === 0 || (!v && kind === "log" && !this.deviceOwner(device))) continue;
          const last = v?.lines.at(-1)?.line.seq ?? 0;
          const at = v?.lines.find((x) => x.line.seq === seq);
          if (last < seq) issues.push({ path: `${kind}/${device}.jsonl`, reason: "file truncated" });
          else if (at?.hash !== hash) issues.push({ path: `${kind}/${device}.jsonl`, reason: "chain diverged" });
        }

    const unique = new Map<string, Issue>();
    for (const i of issues) {
      const k = `${i.path}\n${i.line ?? 0}\n${i.reason}`;
      if (!unique.has(k)) unique.set(k, i);
    }
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    this.issues = [...unique.values()].sort((a, b) => cmp(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || cmp(a.reason, b.reason));
  }

  private async loadKeys() {
    for (const path of [...this.paths].sort()) {
      const m = RE_KEY.exec(path);
      if (!m || m[3] !== this.myId || this.badKeyFiles.has(path)) continue;
      const [, epoch, kid] = m as unknown as [string, string, string];
      const node = this.ms.nodes.get(epoch);
      const file = this.files.get(path); // downloaded by download(); never read here, so that this works offline
      if (!node || !file || this.keys.get(epoch)?.has(kid)) continue;
      try {
        const { key, by } = await unwrapEpochKey(this.me.identity, file.bytes, { listId: this.listId, epoch, kid }, (id) => {
          const d = this.members.get(id);
          return d ? fromB64(d.doc.ed25519_pub) : null;
        });
        if (!this.ms.admitted.has(by) || node.excluded.has(by)) continue; // the wrapper may be admitted by entries not read yet
        this.keys.set(epoch, new Map([...(this.keys.get(epoch) ?? []), [kid, key]]));
      } catch {
        this.badKeyFiles.add(path); // never any detail about the secret
      }
    }
  }

  /** The report of the current state, without syncing. */
  report(): SyncReport {
    const pending: PendingMember[] = [];
    for (const id of [...this.members.keys()].sort())
      if (!this.ms.members.has(id) && !this.ms.gone.has(id)) {
        const why = this.admissibility(id);
        const email = this.members.get(id)?.doc.accounts.find((a) => a.provider === this.adapter.provider)?.email ?? "";
        pending.push({ memberId: id, admissible: why === null, reason: why ?? "ok", email });
      }
    return {
      epoch: this.ms.current,
      heads: [...this.ms.heads],
      owner: this.ms.owner,
      active: [...this.ms.members].sort(),
      issues: [...this.issues],
      pending,
      accessWithoutKey: this.accessWarnings,
      repaired: [...this.repaired],
    };
  }

  /** Compares listAccess() with the accounts declared by active members for this provider. */
  async checkAccess(): Promise<AccountRef[] | null> {
    if (!this.adapter.capabilities.accessList) {
      this.accessWarnings = null;
      return null;
    }
    const access = await this.adapter.listAccess(this.folder);
    const known = new Set<string>();
    for (const id of this.ms.members)
      for (const a of this.members.get(id)?.doc.accounts ?? []) if (a.provider === this.adapter.provider) known.add(a.account_id);
    this.accessWarnings = access.filter((a) => !known.has(a.accountId));
    return this.accessWarnings;
  }

  // ------------------------------------------------------------------ own files

  private headsOf(kind: "log" | "membership"): Heads {
    const h: Heads = {};
    for (const v of [...this.views.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const last = v.lines.at(-1);
      if (v.kind === kind && last) h[v.device] = [last.line.seq, last.hash];
    }
    return h;
  }

  /**
   * Appends lines built from the current head of an own file to the local copy, then recomputes; uploads them at
   * once unless writes are deferred (membership entries are always uploaded at once). Returns the raw lines.
   * If the upload fails the lines stay in the local copy and the next flush uploads them (proposal 0004).
   */
  private async append(kind: "log" | "membership", build: (seq: number, prev: string) => string[]): Promise<string[]> {
    const path = this.ownPath(kind);
    const raws = await this.exclusive(async () => {
      const v = this.views.get(path);
      const last = v?.lines.at(-1);
      const out = build((last?.line.seq ?? 0) + 1, last?.hash ?? genesisPrev(kind, this.listId, this.me.device.deviceId));
      const base = v?.bytes ?? EMPTY;
      const bytes = cat(base, utf8(out.map((r) => `${r}\n`).join("")));
      if ((await this.ackedOf(path)) === undefined) await this.setAcked(path, this.files.get(path)?.bytes.length ?? 0);
      await this.store.put(`raw/${path}`, bytes);
      this.eff.set(path, bytes);
      await this.recompute();
      return out;
    });
    if (!this.deferWrites || kind === "membership") await this.flushFile(path);
    return raws;
  }

  private async appendMembership(epoch: string, op: MembershipOp): Promise<string> {
    const raws = await this.append("membership", (seq, prev) => [
      canonicalize(buildMembershipEntry(this.me.identity, { seq, prev, ts: this.now(), epoch }, op)),
    ]);
    return raws[0] as string;
  }

  private async publishKey(epoch: string, key: Uint8Array, members: Iterable<string>) {
    const kid = keyId(key);
    for (const id of [...members].sort()) {
      const path = `keys/${epoch}/${kid}/${id}.age`;
      const m = this.members.get(id);
      if (!m || this.paths.has(path)) continue;
      try {
        const bytes = await wrapEpochKey(this.me.identity, { memberId: id, ageRecipient: m.doc.age_recipient }, this.listId, epoch, key);
        const meta = await this.adapter.write(this.folder, path, bytes, CREATE_ONLY);
        if (id === this.myId) await this.cacheFile(path, meta.rev, bytes);
        await this.noteWritten(meta);
      } catch (e) {
        if (!(e instanceof StorageExistsError)) throw e; // same path = same key: already done
      }
      this.paths.add(path);
    }
    this.keys.set(epoch, new Map([...(this.keys.get(epoch) ?? []), [kid, key]]));
  }

  /**
   * Housekeeping every writer does before writing (FORMAT.md § 7, § 8.4): declares the merge epoch when there are
   * several heads, publishes a key for the current epoch if it holds none, and tops up key files of members.
   */
  async maintain(): Promise<void> {
    if (!this.ms.members.has(this.myId)) return;
    let merged = false;
    if (!this.ms.current) {
      const parents = [...this.ms.heads];
      await this.appendMembership(mergeEpochId(this.listId, parents), { op: "merge", parents });
      merged = true;
    }
    const cur = this.node(this.ms.current);
    if (!cur) return;
    if (!this.keys.get(cur.id)?.size) await this.publishKey(cur.id, generateListKey(), this.ms.members);
    // a merge epoch gets a fresh ntfy topic, like any new epoch
    if (merged) await this.commit(cur, (d) => setSettings(d, { ntfy_topic: newNtfyTopic(), epoch: cur.id }));
    for (const [epoch, ks] of this.keys) {
      if (this.ms.nodes.get(epoch)?.excluded.has(this.myId) === false)
        for (const key of ks.values()) await this.publishKey(epoch, key, this.ms.members);
    }
  }

  // ------------------------------------------------------------------ admission (invite, admit, remove)

  /** null if admissible, otherwise the reason for refusal (FORMAT.md § 8.5). */
  private admissibility(memberId: string, fingerprint?: string): string | null {
    const m = this.members.get(memberId);
    if (!m) return "document missing";
    if (this.ms.gone.has(memberId)) return "member removed";
    const acct = m.doc.accounts.find((a) => a.provider === this.adapter.provider);
    if (!acct) return "no account declared for this provider";
    if (!this.ms.invites.some((i) => i.provider === this.adapter.provider && i.email.toLowerCase() === acct.email.toLowerCase()))
      return "no valid invitation for this email";
    if (!this.adapter.capabilities.attestation) {
      // no provider attestation: the admitting member vouches for the identity, out of band
      if (fingerprint === undefined) return "fingerprint confirmation required";
      const expected = memberFingerprint(fromB64(m.doc.ed25519_pub), m.doc.age_recipient).join(" ");
      return fingerprint.toLowerCase().trim().split(/\s+/).join(" ") === expected ? null : "fingerprint mismatch";
    }
    const mb = m.meta.modifiedBy;
    if (!mb || mb.accountId !== acct.account_id) return "modifiedBy ≠ declared account";
    if (mb.email !== undefined && mb.email.toLowerCase() !== acct.email.toLowerCase()) return "modifiedBy.email ≠ declared email";
    return null;
  }

  private async requireCurrent(): Promise<EpochNode> {
    await this.maintain();
    const cur = this.node(this.ms.current);
    if (!cur || !this.ms.members.has(this.myId)) throw new Error("you are not an active member of this list");
    return cur;
  }
  private async requireOwner(): Promise<EpochNode> {
    const cur = await this.requireCurrent();
    if (this.ms.owner !== this.myId) throw new Error("only the owner can do this");
    return cur;
  }
  /** Current ownership generation. */
  private get gen(): number {
    return this.ms.owners.length - 1;
  }
  /** Heads of the membership files of a member's devices (optionally all but one device). */
  private membershipHeadsOf(memberId: string, except?: string): Heads {
    const heads = this.headsOf("membership");
    const out: Heads = {};
    for (const d of this.members.get(memberId)?.doc.devices ?? []) {
      const h = heads[d.device_id];
      if (h && d.device_id !== except) out[d.device_id] = h;
    }
    return out;
  }

  /** Member id of the current owner. */
  get owner(): string {
    return this.ms.owner;
  }

  /**
   * Admits consistent invitees: wraps every key held, of every epoch, then writes an admit entry.
   * On a storage without attestation nobody is admitted automatically: `fingerprints` maps a member id to the
   * six words the admitting member obtained from the invitee out of band.
   */
  async admitPending(fingerprints: Record<string, string> = {}): Promise<string[]> {
    const cur = await this.requireCurrent();
    const done: string[] = [];
    for (const id of [...this.members.keys()].sort()) {
      if (this.ms.members.has(id) || this.admissibility(id, fingerprints[id]) !== null) continue;
      for (const [epoch, ks] of this.keys) for (const key of ks.values()) await this.publishKey(epoch, key, [id]);
      await this.appendMembership(cur.id, { op: "admit", member: id });
      done.push(id);
    }
    return done;
  }

  /** Admits one pending member, or throws with the reason (wrong fingerprint, no invitation, ...). */
  async admit(memberId: string, fingerprint?: string): Promise<void> {
    await this.requireCurrent();
    if (this.ms.members.has(memberId)) throw new Error("already a member");
    const why = this.admissibility(memberId, fingerprint);
    if (why !== null) throw new Error(`cannot admit: ${why}`);
    await this.admitPending(fingerprint === undefined ? {} : { [memberId]: fingerprint });
  }

  async invite(email: string): Promise<void> {
    const cur = await this.requireCurrent();
    await this.adapter.share(this.folder, email);
    await this.appendMembership(cur.id, { op: "invite", provider: this.adapter.provider, email });
  }

  /**
   * Owner only. Removal = provider unshare + signed entry; no key changes (FORMAT.md § 8.3).
   * With `rotate`, also starts a new epoch, which cuts the removed member off cryptographically.
   * Returns the new epoch id when rotating, null otherwise.
   */
  async remove(memberId: string, opts: { rotate?: boolean } = {}): Promise<string | null> {
    const cur = await this.requireOwner();
    if (memberId === this.myId) throw new Error("the owner cannot remove itself: transfer ownership first");
    if (!this.ms.members.has(memberId)) throw new Error("unknown or already removed member");
    for (const a of this.members.get(memberId)?.doc.accounts ?? [])
      if (a.provider === this.adapter.provider) await this.adapter.unshare(this.folder, a.email);
    await this.appendMembership(cur.id, { op: "remove", gen: this.gen, member: memberId, seen: this.membershipHeadsOf(memberId) });
    return opts.rotate ? this.rotate() : null;
  }

  /** Owner only. Starts a new epoch with a fresh key for the current members; gone members are cut at the heads seen now. */
  async rotate(): Promise<string> {
    const cur = await this.requireOwner();
    const logHeads = this.headsOf("log");
    const cutoff: Cutoff = {};
    for (const id of [...this.ms.gone].sort()) {
      cutoff[id] = {};
      for (const d of this.members.get(id)?.doc.devices ?? []) {
        const h = logHeads[d.device_id];
        if (h) (cutoff[id] as Heads)[d.device_id] = h;
      }
    }
    const raw = await this.appendMembership(cur.id, { op: "rotate", gen: this.gen, cutoff });
    const epoch = rotateEpochId(this.listId, cur.id, hashLine(raw));
    await this.publishKey(epoch, generateListKey(), this.ms.members);
    await this.exclusive(() => this.recompute());
    const node = this.node(epoch);
    if (node && this.ms.current === epoch) await this.commit(node, (d) => setSettings(d, { ntfy_topic: newNtfyTopic(), epoch }));
    return epoch;
  }

  /** Owner only. Hands ownership to a current member. */
  async transfer(memberId: string): Promise<void> {
    const cur = await this.requireOwner();
    if (memberId === this.myId || !this.ms.members.has(memberId))
      throw new Error("ownership can only be transferred to another current member");
    await this.appendMembership(cur.id, {
      op: "transfer",
      gen: this.gen,
      member: memberId,
      seen: this.membershipHeadsOf(this.myId, this.me.device.deviceId),
    });
  }

  /** Any member except the owner. */
  async leave(): Promise<void> {
    const cur = await this.requireCurrent();
    if (this.ms.owner === this.myId) throw new Error("the owner cannot leave: transfer ownership first");
    await this.appendMembership(cur.id, { op: "leave", seen: this.membershipHeadsOf(this.myId, this.me.device.deviceId) });
  }

  // ------------------------------------------------------------------ write

  private ownCheckpointState(): { last: CheckpointLine | null; ops: number } {
    let last: CheckpointLine | null = null;
    let ops = 0;
    for (const v of this.views.get(this.ownPath("log"))?.lines ?? []) {
      const l = v.line as LogLine;
      if (l.t === "cp") {
        last = l;
        ops = 0;
      } else ops++;
    }
    return { last, ops };
  }

  /** Applies `fn` to the document; writes a log line (preceded by a checkpoint when due) if the transaction is not empty. */
  async transact(fn: (doc: Y.Doc) => void): Promise<boolean> {
    if (!this.deferWrites) return this.commit(await this.requireCurrent(), fn);
    // deferred: no network here; maintain() runs at the next flush (proposal 0004)
    if (!this.ms.members.has(this.myId)) throw new Error("you are not an active member of this list");
    const cur = this.node(this.ms.current);
    // § 8.4: with several heads, a merge entry must be written before anything else
    if (!cur) throw new Error("a merge is pending: connect to the storage to write");
    return this.commit(cur, fn);
  }

  private async commit(cur: EpochNode, fn: (doc: Y.Doc) => void): Promise<boolean> {
    const key = [...(this.keys.get(cur.id) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1))[0]?.[1];
    if (!key) throw new Error("key for the current epoch unavailable: cannot write");
    const payload = captureUpdate(this._doc, fn);
    if (!payload) return false;
    const heads = { log: this.headsOf("log"), membership: this.headsOf("membership") };
    const { last, ops } = this.ownCheckpointState();
    const due = ops >= CHECKPOINT_EVERY && canonicalize(heads) !== canonicalize(last?.heads ?? { log: {}, membership: {} });
    await this.append("log", (seq, prev) => {
      const out: string[] = [];
      if (due) out.push(buildCheckpointLine({ device: this.me.device, seq, prev, ts: this.now(), heads }));
      const p = due ? hashLine(out[0] as string) : prev;
      out.push(
        buildOpLine({
          listId: this.listId,
          device: this.me.device,
          epoch: cur.id,
          seq: due ? seq + 1 : seq,
          prev: p,
          ts: this.now(),
          key,
          payload,
        }),
      );
      return out;
    });
    return true;
  }

  /** Writes a checkpoint line now (heads of every file this device has accepted). */
  async checkpoint(): Promise<void> {
    const heads = { log: this.headsOf("log"), membership: this.headsOf("membership") };
    await this.append("log", (seq, prev) => [buildCheckpointLine({ device: this.me.device, seq, prev, ts: this.now(), heads })]);
  }

  /**
   * Explicit restoration of another device's truncated or missing file from the local copy (FORMAT.md § 10.3).
   * Refused unless the remote file is a strict prefix of the local copy. Never called automatically.
   */
  async restoreFile(path: string): Promise<void> {
    if (!RE_FILE.test(path)) throw new Error("restore refused: not a log or membership file");
    const l = (await this.store.get(`raw/${path}`)) ?? EMPTY;
    const meta = (await this.adapter.list(this.folder, path.split("/")[0] as string)).find((m) => m.path === path);
    const r = meta ? await this.adapter.read({ folder: this.folder, path }) : EMPTY;
    if (!(startsWith(l, r) && l.length > r.length))
      throw new Error("restore refused: the remote file is not a strict prefix of the local copy");
    await this.adapter.write(this.folder, path, l, meta ? { ifRev: meta.rev } : CREATE_ONLY);
  }

  // ------------------------------------------------------------------ read

  /** Generic JSON view: `settings` + roots declared by the application. */
  state(): Record<string, unknown> {
    return docState(this._doc, this.app);
  }
  /** Does this client hold a key of the epoch (default: the current one)? */
  hasKey(epoch: string | null = this.ms.current): boolean {
    return epoch !== null && (this.keys.get(epoch)?.size ?? 0) > 0;
  }
  listName(): string {
    const k = this.keys.get(this.ms.genesis)?.get(this.manifest.name.kid);
    if (!k) throw new Error("key unavailable");
    return decryptListName(this.manifest, k);
  }
  memberDoc(id: string): MemberDoc | undefined {
    return this.members.get(id)?.doc;
  }
}
