import {
  canonicalize,
  type DeviceKey,
  fromB64,
  fromUtf8,
  generateListKey,
  type MemberIdentity,
  newListId,
  newNtfyTopic,
  unwrapListKey,
  utf8,
  wrapListKey,
} from "@strandbox/crypto";
import * as Y from "yjs";
import type { AccountRef, FileMeta, FolderRef, StorageAdapter } from "../storage.js";
import { type AppSpec, captureUpdate, checkAppSpec, docState, REMOTE, setSettings } from "../ydoc.js";
import { buildLogLine, type ChainCursor, decryptLogLine, initialCursor, validateLogFile } from "./log.js";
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
  computeMembership,
  type MembershipEntry,
  type MembershipOp,
  type MembershipState,
  validateMembershipFile,
} from "./membership.js";

/** Format v1 is frozen: this engine only reads. */
const READ_ONLY: boolean = true;
const refuseWrite = () => {
  if (READ_ONLY) throw new Error("format v1 is read-only");
};

export const DEFAULT_NTFY = "https://ntfy.sh";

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
}
export interface SyncReport {
  epoch: number;
  active: string[];
  issues: Issue[];
  pending: PendingMember[];
  /** Accounts with provider-side access that are not active members. */
  accessWithoutKey: AccountRef[];
}
interface FileState {
  rev?: string;
  cursor: ChainCursor;
  issue?: Issue;
}
interface OwnFile {
  bytes: Uint8Array;
  rev?: string;
  cursor: ChainCursor;
}

const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const enc = (o: unknown) => utf8(`${canonicalize(o)}\n`);
const concatBytes = (a: Uint8Array, b: Uint8Array) => {
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
};

export class ListEngine {
  readonly doc = new Y.Doc();
  manifest!: ListManifest;
  private members = new Map<string, { doc: MemberDoc; meta: FileMeta }>();
  private memberIssues: Issue[] = [];
  private membershipBytes = new Map<string, { rev: string; bytes: Uint8Array }>();
  private entries: MembershipEntry[] = [];
  private membershipIssues: Issue[] = [];
  private logs = new Map<string, FileState>();
  private keys = new Map<number, Uint8Array>();
  ms!: MembershipState;
  private ownLog!: OwnFile;
  private ownMembership!: OwnFile;
  private listing: FileMeta[] = [];

  private constructor(
    readonly adapter: StorageAdapter,
    readonly folder: FolderRef,
    readonly me: Me,
    readonly app: AppSpec,
    private readonly now: () => string,
  ) {
    checkAppSpec(app);
  }

  get listId(): string {
    return this.manifest.list_id;
  }
  get epoch(): number {
    return this.ms.currentEpoch;
  }
  private get logPath() {
    return `log/${this.me.device.deviceId}.jsonl`;
  }
  private get membershipPath() {
    return `membership/${this.me.device.deviceId}.jsonl`;
  }

  // ------------------------------------------------------------------ create / open

  static async create(adapter: StorageAdapter, me: Me, app: AppSpec, name: string, opts: { now?: () => string } = {}): Promise<ListEngine> {
    refuseWrite();
    checkAppSpec(app);
    const folder = await adapter.createFolder(name);
    const e = new ListEngine(adapter, folder, me, app, opts.now ?? isoNow);
    const listId = newListId();
    const key1 = generateListKey();
    e.manifest = buildManifest(me.identity, listId, e.now(), name, key1, app);
    await adapter.write(folder, "list.json", enc(e.manifest));
    await e.writeOwnMemberDoc();
    await adapter.write(folder, `keys/1/${me.identity.memberId}.age`, await wrapListKey(me.identity, me.identity, listId, 1, key1));
    e.keys.set(1, key1);
    e.initOwnFiles();
    await e.sync();
    await e.transact((d) => setSettings(d, { name, ntfy_server: DEFAULT_NTFY, ntfy_topic: newNtfyTopic(), epoch: 1 }));
    return e;
  }

  /**
   * Opens an existing list (member or invitee). The invitee writes its members/<id>.json if missing.
   * Refuses (UnsupportedAppError), before any write, if the list's application or schema is not `app`'s.
   */
  static async open(
    adapter: StorageAdapter,
    folder: FolderRef,
    me: Me,
    app: AppSpec,
    opts: { now?: () => string } = {},
  ): Promise<ListEngine> {
    const e = new ListEngine(adapter, folder, me, app, opts.now ?? isoNow);
    e.manifest = parseManifest(JSON.parse(fromUtf8(await adapter.read({ folder, path: "list.json" }))));
    assertAppSupported(e.manifest, app);
    e.initOwnFiles();
    await e.sync();
    return e;
  }

  private initOwnFiles() {
    this.ownLog = { bytes: new Uint8Array(0), cursor: initialCursor("log", this.listId, this.me.device.deviceId) };
    this.ownMembership = { bytes: new Uint8Array(0), cursor: initialCursor("membership", this.listId, this.me.device.deviceId) };
  }

  private async writeOwnMemberDoc(): Promise<void> {
    refuseWrite();
    const path = `members/${this.me.identity.memberId}.json`;
    const acct = await this.adapter.account();
    const existing = this.members.get(this.me.identity.memberId);
    const accounts: MemberAccount[] = [
      { provider: this.adapter.provider, account_id: acct.accountId, email: acct.email },
      ...(this.me.extraAccounts ?? []).filter((a) => a.provider !== this.adapter.provider),
    ];
    const devices = existing ? [...existing.doc.devices] : [];
    if (!devices.some((d) => d.device_id === this.me.device.deviceId)) devices.push(deviceEntry(this.me.device, this.now()));
    const doc = buildMemberDoc(this.me.identity, accounts, devices);
    await this.adapter.write(this.folder, path, enc(doc), existing?.meta.rev);
  }

  // ------------------------------------------------------------------ sync

  async sync(): Promise<SyncReport> {
    this.listing = await this.adapter.list(this.folder, "");
    const byPath = new Map(this.listing.map((m) => [m.path, m]));
    await this.loadMembers();
    const creator = this.members.get(this.manifest.creator);
    if (!creator) throw new Error("list.json: creator's member document not found");
    if (!verifyManifest(this.manifest, fromB64(creator.doc.ed25519_pub))) throw new Error("list.json: invalid signature");
    await this.loadMembership();
    await this.loadKeys(byPath);
    await this.loadLogs();
    return this.report();
  }

  private async loadMembers() {
    this.memberIssues = [];
    const seen = new Set<string>();
    for (const meta of this.listing.filter((m) => /^members\/[a-z2-7]+\.json$/.test(m.path))) {
      const id = meta.path.slice(8, -5);
      seen.add(id);
      const cached = this.members.get(id);
      if (cached && cached.meta.rev === meta.rev) continue;
      try {
        const doc = validateMemberDoc(JSON.parse(fromUtf8(await this.read(meta.path))), id);
        this.members.set(id, { doc, meta });
      } catch (e) {
        this.members.delete(id);
        this.memberIssues.push({ path: meta.path, reason: (e as Error).message });
      }
    }
    for (const id of [...this.members.keys()]) if (!seen.has(id)) this.members.delete(id);
  }

  private deviceOwner(deviceId: string): { memberId: string; pub: Uint8Array } | null {
    for (const [memberId, { doc }] of this.members) {
      const d = doc.devices.find((x) => x.device_id === deviceId);
      if (d) return { memberId, pub: fromB64(d.ed25519_pub) };
    }
    return null;
  }

  private async loadMembership() {
    for (const meta of this.listing.filter((m) => /^membership\/d_[a-z2-7]+\.jsonl$/.test(m.path))) {
      const c = this.membershipBytes.get(meta.path);
      if (c?.rev === meta.rev) continue;
      this.membershipBytes.set(meta.path, { rev: meta.rev, bytes: await this.read(meta.path) });
    }
    const resolve = (by: string) => {
      const m = this.members.get(by);
      return m ? { edPub: fromB64(m.doc.ed25519_pub), deviceIds: new Set(m.doc.devices.map((d) => d.device_id)) } : null;
    };
    this.entries = [];
    this.membershipIssues = [];
    for (const [path, { rev, bytes }] of this.membershipBytes) {
      const deviceId = path.slice(11, -6);
      const r = validateMembershipFile(bytes, initialCursor("membership", this.listId, deviceId), deviceId, resolve);
      this.entries.push(...r.valid.map((v) => v.line));
      if (r.issue) this.membershipIssues.push({ path, ...r.issue });
      if (deviceId === this.me.device.deviceId) this.ownMembership = { bytes, rev, cursor: r.cursor };
    }
    this.ms = computeMembership(this.manifest.creator, this.entries);
  }

  /** Public key of a member allowed to wrap the key of epoch `epoch`. */
  private wrapperPub(memberId: string, epoch: number): Uint8Array | null {
    if (!this.ms.admitted.has(memberId)) return null;
    const r = this.ms.removedAt.get(memberId);
    if (r !== undefined && epoch >= r) return null;
    const m = this.members.get(memberId);
    return m ? fromB64(m.doc.ed25519_pub) : null;
  }

  private async loadKeys(byPath: Map<string, FileMeta>) {
    for (let e = 1; e <= this.ms.currentEpoch; e++) {
      if (this.keys.has(e)) continue;
      const path = `keys/${e}/${this.me.identity.memberId}.age`;
      if (!byPath.has(path)) continue;
      try {
        const { key } = await unwrapListKey(this.me.identity, await this.read(path), { listId: this.listId, epoch: e }, (id) =>
          this.wrapperPub(id, e),
        );
        this.keys.set(e, key);
      } catch {
        // reported through the missing key; never any detail about the secret
      }
    }
  }

  private async loadLogs() {
    for (const meta of this.listing.filter((m) => /^log\/d_[a-z2-7]+\.jsonl$/.test(m.path))) {
      const deviceId = meta.path.slice(4, -6);
      const owner = this.deviceOwner(deviceId);
      let st = this.logs.get(meta.path);
      if (!st) {
        st = { cursor: initialCursor("log", this.listId, deviceId) };
        this.logs.set(meta.path, st);
      }
      if (st.rev === meta.rev) continue;
      if (!owner || !this.ms.admitted.has(owner.memberId)) continue; // unknown device or member not admitted yet: pending
      const bytes = await this.read(meta.path);
      const r = validateLogFile(bytes, st.cursor, owner.pub);
      const removedAt = this.ms.removedAt.get(owner.memberId);
      let pending = false;
      let stop = false;
      for (const v of r.valid) {
        if (removedAt !== undefined && v.line.epoch >= removedAt) {
          stop = true; // lines after the removal: ignored
          break;
        }
        const key = this.keys.get(v.line.epoch);
        if (!key) {
          pending = true;
          break;
        }
        let payload: Uint8Array;
        try {
          payload = decryptLogLine(v.line, key, this.listId, deviceId);
        } catch {
          st.issue = { path: meta.path, line: v.index, reason: "decryption failed" };
          stop = true;
          break;
        }
        try {
          Y.applyUpdate(this.doc, payload, REMOTE);
        } catch {
          st.issue = { path: meta.path, line: v.index, reason: "invalid Yjs update" };
          stop = true;
          break;
        }
        st.cursor = v.cursorAfter;
      }
      if (!stop && !pending && r.issue) st.issue = { path: meta.path, ...r.issue };
      if (!pending) st.rev = meta.rev;
      if (deviceId === this.me.device.deviceId) this.ownLog = { bytes, rev: meta.rev, cursor: st.cursor };
    }
  }

  private report(): SyncReport {
    const issues: Issue[] = [...this.memberIssues, ...this.membershipIssues];
    for (const st of this.logs.values()) if (st.issue) issues.push(st.issue);
    const pending: PendingMember[] = [];
    for (const id of this.members.keys())
      if (!this.ms.admitted.has(id)) {
        const why = this.admissibility(id);
        pending.push({ memberId: id, admissible: why === null, reason: why ?? "ok" });
      }
    return {
      epoch: this.ms.currentEpoch,
      active: [...this.ms.active].sort(),
      issues,
      pending,
      accessWithoutKey: this.lastAccessWarnings,
    };
  }

  private lastAccessWarnings: AccountRef[] = [];

  /** Compares listAccess() with the accounts declared by active members for this provider. */
  async checkAccess(): Promise<AccountRef[]> {
    const access = await this.adapter.listAccess(this.folder);
    const known = new Set<string>();
    for (const id of this.ms.active)
      for (const a of this.members.get(id)?.doc.accounts ?? []) if (a.provider === this.adapter.provider) known.add(a.account_id);
    this.lastAccessWarnings = access.filter((a) => !known.has(a.accountId));
    return this.lastAccessWarnings;
  }

  // ------------------------------------------------------------------ admission

  /** null if admissible, otherwise the reason for refusal. */
  private admissibility(memberId: string): string | null {
    const m = this.members.get(memberId);
    if (!m) return "document missing";
    if (this.ms.removedAt.has(memberId)) return "member removed";
    const acct = m.doc.accounts.find((a) => a.provider === this.adapter.provider);
    if (!acct) return "no account declared for this provider";
    const mb = m.meta.modifiedBy;
    if (!mb || mb.accountId !== acct.account_id) return "modifiedBy ≠ declared account";
    if (mb.email !== undefined && mb.email.toLowerCase() !== acct.email.toLowerCase()) return "modifiedBy.email ≠ declared email";
    const invited = this.ms.invites.some((i) => i.provider === this.adapter.provider && i.email.toLowerCase() === acct.email.toLowerCase());
    if (!invited) return "no valid invitation for this email";
    return null;
  }

  /** Admits consistent invitees: wraps the keys (every epoch held) and writes an admit entry. */
  async admitPending(): Promise<string[]> {
    refuseWrite();
    this.requireActive();
    const done: string[] = [];
    for (const [id, m] of this.members) {
      if (this.ms.admitted.has(id) || this.admissibility(id) !== null) continue;
      for (const [epoch, key] of [...this.keys].sort((a, b) => a[0] - b[0])) {
        const path = `keys/${epoch}/${id}.age`;
        if (this.listing.some((f) => f.path === path)) continue;
        await this.adapter.write(
          this.folder,
          path,
          await wrapListKey(this.me.identity, { memberId: id, ageRecipient: m.doc.age_recipient }, this.listId, epoch, key),
        );
      }
      await this.appendMembership({ op: "admit", member: id });
      done.push(id);
    }
    if (done.length) await this.sync();
    return done;
  }

  async invite(email: string): Promise<void> {
    refuseWrite();
    this.requireActive();
    await this.adapter.share(this.folder, email);
    await this.appendMembership({ op: "invite", provider: this.adapter.provider, email });
  }

  /** Removal: unshare, new key wrapped for the remaining members, remove entry, new ntfy topic. */
  async remove(memberId: string): Promise<number> {
    refuseWrite();
    this.requireActive();
    if (!this.ms.active.has(memberId)) throw new Error("unknown or already removed member");
    const target = this.members.get(memberId);
    for (const a of target?.doc.accounts ?? []) if (a.provider === this.adapter.provider) await this.adapter.unshare(this.folder, a.email);
    const newEpoch = this.ms.currentEpoch + 1;
    const key = generateListKey();
    for (const id of this.ms.active) {
      if (id === memberId) continue;
      const m = this.members.get(id);
      if (!m) continue;
      await this.adapter.write(
        this.folder,
        `keys/${newEpoch}/${id}.age`,
        await wrapListKey(this.me.identity, { memberId: id, ageRecipient: m.doc.age_recipient }, this.listId, newEpoch, key),
      );
    }
    await this.appendMembership({ op: "remove", member: memberId, new_epoch: newEpoch });
    this.keys.set(newEpoch, key);
    await this.sync();
    await this.transact((d) => setSettings(d, { ntfy_topic: newNtfyTopic(), epoch: newEpoch }));
    return newEpoch;
  }

  private requireActive() {
    if (!this.ms.active.has(this.me.identity.memberId)) throw new Error("you are not an active member of this list");
  }

  private async appendMembership(op: MembershipOp) {
    refuseWrite();
    const c = this.ownMembership.cursor;
    const entry = buildMembershipEntry(
      this.me.identity,
      { seq: c.lastSeq + 1, prev: c.prev, ts: this.now(), epoch: this.ms.currentEpoch },
      op,
    );
    const bytes = concatBytes(this.ownMembership.bytes, enc(entry));
    const meta = await this.adapter.write(this.folder, this.membershipPath, bytes, this.ownMembership.rev);
    this.ownMembership = { bytes, rev: meta.rev, cursor: c };
    this.membershipBytes.set(this.membershipPath, { rev: meta.rev, bytes });
    await this.loadMembership();
  }

  // ------------------------------------------------------------------ write

  /** Applies `fn` to the document; writes a log line if the transaction is not empty. */
  async transact(fn: (doc: Y.Doc) => void): Promise<boolean> {
    refuseWrite();
    const payload = captureUpdate(this.doc, fn);
    if (!payload) return false;
    const epoch = this.ms.currentEpoch;
    const key = this.keys.get(epoch);
    if (!key) throw new Error(`key for epoch ${epoch} unavailable: cannot write`);
    const c = this.ownLog.cursor;
    const { raw } = buildLogLine({
      listId: this.listId,
      device: this.me.device,
      epoch,
      seq: c.lastSeq + 1,
      prev: c.prev,
      ts: this.now(),
      key,
      payload,
    });
    const bytes = concatBytes(this.ownLog.bytes, utf8(`${raw}\n`));
    const meta = await this.adapter.write(this.folder, this.logPath, bytes, this.ownLog.rev);
    const r = validateLogFile(bytes, c, this.me.device.pub);
    this.ownLog = { bytes, rev: meta.rev, cursor: r.cursor };
    this.logs.set(this.logPath, { rev: meta.rev, cursor: r.cursor });
    return true;
  }

  // ------------------------------------------------------------------ read

  /** Generic JSON view: `settings` + roots declared by the application. */
  state(): Record<string, unknown> {
    return docState(this.doc, this.app);
  }
  hasKey(epoch: number): boolean {
    return this.keys.has(epoch);
  }
  listName(): string {
    const k = this.keys.get(this.manifest.name.epoch);
    if (!k) throw new Error("key unavailable");
    return decryptListName(this.manifest, k);
  }
  memberDoc(id: string): MemberDoc | undefined {
    return this.members.get(id)?.doc;
  }

  private read(path: string): Promise<Uint8Array> {
    return this.adapter.read({ folder: this.folder, path });
  }
}
