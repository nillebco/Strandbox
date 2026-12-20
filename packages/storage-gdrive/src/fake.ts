/**
 * In-memory fake of the subset of Drive REST v3 used by GDriveAdapter, exposed as a fetch function. Test-only.
 * It reproduces what matters for the adapter: names not unique in a folder, no create-only, no If-Match,
 * creator-owned files, access inherited from folder permissions, lastModifyingUser, md5Checksum, changes.list.
 * Accounts can be narrowed to the `drive.file` scope (`useFileScope`, docs/proposals/0008-drive-file-scope.md).
 * Hooks let tests inject rate limits and concurrent writers. `dump()` / `FakeDrive.load()` use the JSON format of the
 * Python port (python/tests/fake_gdrive.py), so a TypeScript and a Python client can work on the same state in turn.
 */
import { createHash } from "node:crypto";
import type { FetchLike } from "./http.js";

const FOLDER = "application/vnd.google-apps.folder";

export interface FakeAccount {
  permissionId: string;
  email: string;
  token: string;
  /** When false, other users do not see this account's emailAddress (undocumented Drive behaviour). */
  emailVisible: boolean;
}
interface Perm {
  id: string;
  type: "user";
  role: "writer" | "reader";
  emailAddress: string;
  pendingOwner?: boolean;
}
export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  createdTime: string;
  data: Uint8Array;
  owner: string;
  lastModifier: string;
  version: number;
  trashed: boolean;
  perms: Perm[];
  appData: boolean;
}
export interface FakeDriveDump {
  v: 1;
  accounts: FakeAccount[];
  files: (Omit<FakeFile, "data"> & { data: string })[];
  changes: { seq: number; fileId: string }[];
  clock: number;
  idCounter: number;
}
export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  account: FakeAccount | null;
}
export type FakeResponse = { status: number; body: unknown };

const json = (status: number, body: unknown): FakeResponse => ({ status, body });
const err = (status: number, reason: string, message: string) => json(status, { error: { code: status, message, errors: [{ reason }] } });

export class FakeDrive {
  readonly accounts: FakeAccount[] = [];
  readonly files = new Map<string, FakeFile>();
  private changes: { seq: number; fileId: string }[] = [];
  private clock = Date.parse("2026-12-20T10:00:00.000Z");
  private idCounter = 0;
  /** Count of requests per "METHOD path-kind", for assertions. */
  readonly calls: string[] = [];
  /** Called before every request; returning a response short-circuits it (rate limits, failures). */
  before?: (r: FakeRequest) => FakeResponse | undefined;
  /** Called after a successful file creation (lets a test add a concurrent duplicate). */
  afterCreate?: (f: FakeFile) => void;
  /**
   * Accounts whose token only has `drive.file`, with the items picked in the Picker. Not part of `dump()`: it models
   * the token, not the Drive state. What it reproduces (proposal 0008):
   * - an item is reachable when it, or one of its ancestors, was picked or created by the account (V6/V6b verified on
   *   real Drive for picked folders; V6c, children written by others in a folder the app created, is assumed);
   * - `changes.list` only reports the account's own files and the picked items (V6d, the pessimistic assumption).
   */
  private readonly fileScope = new Map<string, Set<string>>();

  /** Narrows an account's token to `drive.file`: from now on it reaches only what it created or picked. */
  useFileScope(a: FakeAccount): void {
    if (!this.fileScope.has(a.permissionId)) this.fileScope.set(a.permissionId, new Set());
  }
  /** What the Google Picker does when the user picks an item: grants the app access to it (drive.file). */
  grant(a: FakeAccount, fileId: string): void {
    this.fileScope.get(a.permissionId)?.add(fileId);
  }
  /** The token's scope lets it reach this item (always true for a full-`drive` token). */
  private reach(a: FakeAccount, f: FakeFile | undefined): boolean {
    const picked = this.fileScope.get(a.permissionId);
    if (!picked) return true;
    for (let cur = f, depth = 0; cur && depth < 50; cur = this.files.get(cur.parents[0] ?? ""), depth++)
      if (picked.has(cur.id) || cur.owner === a.permissionId) return true;
    return false;
  }

  /** The whole state as JSON (shared format with python/tests/fake_gdrive.py). */
  dump(): FakeDriveDump {
    return {
      v: 1,
      accounts: this.accounts.map((a) => ({ ...a })),
      files: [...this.files.values()].map((f) => ({
        ...f,
        data: Buffer.from(f.data).toString("base64"),
        parents: [...f.parents],
        perms: f.perms.map((p) => ({ ...p })),
      })),
      changes: this.changes.map((c) => ({ ...c })),
      clock: this.clock,
      idCounter: this.idCounter,
    };
  }

  static load(d: FakeDriveDump): FakeDrive {
    if (d.v !== 1) throw new Error("fake drive dump: unknown version");
    const fd = new FakeDrive();
    fd.accounts.push(...d.accounts.map((a) => ({ ...a })));
    for (const f of d.files) fd.files.set(f.id, { ...f, data: new Uint8Array(Buffer.from(f.data, "base64")), parents: [...f.parents] });
    fd.changes = d.changes.map((c) => ({ ...c }));
    fd.clock = d.clock;
    fd.idCounter = d.idCounter;
    return fd;
  }

  addAccount(email: string, opts: { emailVisible?: boolean } = {}): FakeAccount {
    const n = this.accounts.length + 1;
    const a = { permissionId: `perm${n}${"0".repeat(10)}`, email, token: `token-${n}`, emailVisible: opts.emailVisible ?? true };
    this.accounts.push(a);
    return a;
  }

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }
  newId(): string {
    return `f${String(++this.idCounter).padStart(6, "0")}${createHash("sha256").update(String(this.idCounter)).digest("hex").slice(0, 10)}`;
  }
  private change(fileId: string) {
    this.changes.push({ seq: this.changes.length + 1, fileId });
  }

  // ---------------------------------------------------------------- access model

  private role(a: FakeAccount, f: FakeFile | undefined, depth = 0): "owner" | "writer" | "reader" | null {
    if (!f || depth > 50) return null;
    if (depth === 0 && !this.reach(a, f)) return null;
    if (f.owner === a.permissionId) return "owner";
    const p = f.perms.find((x) => x.id === a.permissionId);
    if (p) return p.role;
    for (const parent of f.parents) {
      const r = this.role(a, this.files.get(parent), depth + 1);
      if (r) return r === "owner" ? "writer" : r;
    }
    return null;
  }
  private canWrite = (a: FakeAccount, f: FakeFile | undefined) => {
    const r = this.role(a, f);
    return r === "owner" || r === "writer";
  };

  private user(id: string, viewer: FakeAccount) {
    const u = this.accounts.find((x) => x.permissionId === id);
    return { permissionId: id, ...(u && (u.emailVisible || u === viewer) ? { emailAddress: u.email } : {}) };
  }
  private view(f: FakeFile, viewer: FakeAccount) {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      parents: f.parents,
      createdTime: f.createdTime,
      version: String(f.version),
      trashed: f.trashed,
      ownedByMe: f.owner === viewer.permissionId,
      ...(f.mimeType === FOLDER ? {} : { size: String(f.data.length), md5Checksum: createHash("md5").update(f.data).digest("hex") }),
      lastModifyingUser: this.user(f.lastModifier, viewer),
    };
  }

  // ---------------------------------------------------------------- direct manipulation (tests)

  /** Creates a file bypassing the API (e.g. a duplicate written by someone else). */
  put(owner: FakeAccount, parent: string, name: string, data: Uint8Array, mimeType = "application/octet-stream"): FakeFile {
    const f: FakeFile = {
      id: this.newId(),
      name,
      mimeType,
      parents: [parent],
      createdTime: this.now(),
      data,
      owner: owner.permissionId,
      lastModifier: owner.permissionId,
      version: 1,
      trashed: false,
      perms: [],
      appData: false,
    };
    this.files.set(f.id, f);
    this.change(f.id);
    return f;
  }
  /** Finds files by name (and optional parent). */
  find(name: string, parent?: string): FakeFile[] {
    return [...this.files.values()].filter((f) => f.name === name && !f.trashed && (!parent || f.parents.includes(parent)));
  }
  /** Path of a file relative to `root`, or null. */
  pathOf(f: FakeFile, root: string): string | null {
    const parts = [f.name];
    let cur = f;
    for (let i = 0; i < 20; i++) {
      const p = cur.parents[0];
      if (p === root) return parts.reverse().join("/");
      const pf = p ? this.files.get(p) : undefined;
      if (!pf) return null;
      parts.push(pf.name);
      cur = pf;
    }
    return null;
  }

  // ---------------------------------------------------------------- query language

  private matches(q: string, f: FakeFile): boolean {
    const toks = q.match(/'(?:[^'\\]|\\.)*'|!=|=|\(|\)|[A-Za-z_]+/g) ?? [];
    let i = 0;
    const unq = (s: string) => s.slice(1, -1).replace(/\\(.)/g, "$1");
    const expr = (): boolean => {
      let v = term();
      while (toks[i] === "or") {
        i++;
        const r = term();
        v = v || r;
      }
      return v;
    };
    const term = (): boolean => {
      let v = factor();
      while (toks[i] === "and") {
        i++;
        const r = factor();
        v = v && r;
      }
      return v;
    };
    const factor = (): boolean => {
      const tk = toks[i++] as string;
      if (tk === "(") {
        const v = expr();
        i++; // ")"
        return v;
      }
      if (tk.startsWith("'")) {
        if (toks[i++] !== "in" || toks[i++] !== "parents") throw new Error(`fake drive: unsupported query ${q}`);
        return f.parents.includes(unq(tk));
      }
      const op = toks[i++];
      const val = toks[i++] as string;
      const actual = tk === "name" ? f.name : tk === "mimeType" ? f.mimeType : tk === "trashed" ? String(f.trashed) : undefined;
      if (actual === undefined) throw new Error(`fake drive: unsupported field ${tk}`);
      const expected = val.startsWith("'") ? unq(val) : val;
      return op === "=" ? actual === expected : actual !== expected;
    };
    const v = expr();
    if (i !== toks.length) throw new Error(`fake drive: trailing query tokens in ${q}`);
    return v;
  }

  // ---------------------------------------------------------------- HTTP

  readonly fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const token = init.headers.Authorization?.replace(/^Bearer /, "");
    const r: FakeRequest = {
      method: init.method,
      path: u.pathname,
      query: u.searchParams,
      account: this.accounts.find((a) => a.token === token) ?? null,
    };
    this.calls.push(
      `${init.method} ${u.pathname.replace(/\/files\/[^/]+/, "/files/:id").replace(/\/permissions\/[^/]+/, "/permissions/:pid")}`,
    );
    const res = this.before?.(r) ?? (r.account ? this.route(r, init.body) : err(401, "authError", "Invalid Credentials"));
    const bytes =
      res.body instanceof Uint8Array ? res.body : new TextEncoder().encode(res.body === undefined ? "" : JSON.stringify(res.body));
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
      text: async () => new TextDecoder().decode(bytes),
    };
  };

  private body(b: Uint8Array | string | undefined): Uint8Array {
    return typeof b === "string" ? new TextEncoder().encode(b) : (b ?? new Uint8Array());
  }

  private parseMultipart(b: Uint8Array): { meta: Record<string, unknown>; data: Uint8Array } {
    const s = new TextDecoder("latin1").decode(b);
    const boundary = (s.match(/^--([^\r\n]+)\r\n/) as RegExpMatchArray)[1] as string;
    const metaStart = s.indexOf("\r\n\r\n") + 4;
    const metaEnd = s.indexOf(`\r\n--${boundary}\r\n`, metaStart);
    const meta = JSON.parse(new TextDecoder().decode(b.subarray(metaStart, metaEnd)));
    const dataStart = s.indexOf("\r\n\r\n", metaEnd + 4) + 4;
    const dataEnd = s.lastIndexOf(`\r\n--${boundary}--`);
    return { meta, data: b.slice(dataStart, dataEnd) };
  }

  private create(a: FakeAccount, meta: Record<string, unknown>, data: Uint8Array): FakeResponse {
    const id = (meta.id as string | undefined) ?? this.newId();
    if (this.files.has(id)) return err(409, "fileIdInUse", "The provided file ID is already in use.");
    const parents = (meta.parents as string[] | undefined) ?? ["root"];
    const appData = parents[0] === "appDataFolder";
    if (!appData && parents[0] !== "root" && !this.canWrite(a, this.files.get(parents[0] as string)))
      return err(404, "notFound", "File not found.");
    const f: FakeFile = {
      id,
      name: meta.name as string,
      mimeType: (meta.mimeType as string | undefined) ?? "application/octet-stream",
      parents: appData ? [`appData:${a.permissionId}`] : parents,
      createdTime: this.now(),
      data,
      owner: a.permissionId,
      lastModifier: a.permissionId,
      version: 1,
      trashed: false,
      perms: [],
      appData,
    };
    if (meta.pendingOwner !== undefined) return err(400, "invalid", "bad request");
    this.files.set(id, f);
    this.change(id);
    this.afterCreate?.(f);
    return json(200, this.view(f, a));
  }

  private route(r: FakeRequest, rawBody: Uint8Array | string | undefined): FakeResponse {
    const a = r.account as FakeAccount;
    const m = r.method;
    const p = r.path;
    if (p === "/drive/v3/about" && m === "GET") return json(200, { user: { permissionId: a.permissionId, emailAddress: a.email } });
    if (p === "/drive/v3/files/generateIds" && m === "GET")
      return json(200, { ids: Array.from({ length: Number(r.query.get("count") ?? 10) }, () => this.newId()), kind: "drive#generatedIds" });
    if (p === "/drive/v3/files" && m === "GET") {
      const q = r.query.get("q") ?? "";
      const appSpace = r.query.get("spaces") === "appDataFolder";
      const all = [...this.files.values()].filter((f) =>
        appSpace ? f.appData && f.parents[0] === `appData:${a.permissionId}` : !f.appData && this.role(a, f) !== null,
      );
      const hits = all.filter((f) => this.matches(q, f));
      const size = Number(r.query.get("pageSize") ?? 100);
      const start = Number(r.query.get("pageToken") ?? 0);
      const page = hits.slice(start, start + size);
      return json(200, {
        files: page.map((f) => this.view(f, a)),
        ...(start + size < hits.length ? { nextPageToken: String(start + size) } : {}),
      });
    }
    if (p === "/drive/v3/files" && m === "POST")
      return this.create(a, JSON.parse(new TextDecoder().decode(this.body(rawBody))), new Uint8Array());
    if (p === "/upload/drive/v3/files" && m === "POST") {
      const { meta, data } = this.parseMultipart(this.body(rawBody));
      return this.create(a, meta, data);
    }
    const upMatch = p.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (upMatch && m === "PATCH") {
      const mm = upMatch;
      const f = this.files.get(decodeURIComponent(mm[1] as string));
      if (!f || f.trashed || (f.appData ? f.owner !== a.permissionId : !this.canWrite(a, f)))
        return err(404, "notFound", "File not found.");
      f.data = this.body(rawBody).slice();
      f.version++;
      f.lastModifier = a.permissionId;
      this.change(f.id);
      return json(200, this.view(f, a));
    }
    const fileMatch = p.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch) {
      const mm = fileMatch;
      const f = this.files.get(decodeURIComponent(mm[1] as string));
      const visible = f && !f.trashed && (f.appData ? f.owner === a.permissionId : this.role(a, f) !== null);
      if (!f || !visible) return err(404, "notFound", "File not found.");
      if (m === "GET") return r.query.get("alt") === "media" ? { status: 200, body: f.data.slice() } : json(200, this.view(f, a));
      if (m === "PATCH" && r.query.has("removeParents")) {
        // removing a file from a folder needs write access to that folder, not ownership of the file
        const gone = (r.query.get("removeParents") ?? "").split(",").filter(Boolean);
        if (!gone.every((pid) => f.parents.includes(pid) && this.canWrite(a, this.files.get(pid))))
          return err(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
        f.parents = f.parents.filter((pid) => !gone.includes(pid));
        this.change(f.id);
        return json(200, { id: f.id });
      }
      if (m === "PATCH" && !r.query.has("removeParents")) {
        // metadata update (files.update): only the name is modelled; writers may rename (Drive roles reference)
        if (!this.canWrite(a, f))
          return err(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
        const b = JSON.parse(new TextDecoder().decode(this.body(rawBody)) || "{}") as { name?: string };
        if (typeof b.name === "string") f.name = b.name;
        f.version++;
        this.change(f.id);
        return json(200, this.view(f, a));
      }
      if (m === "DELETE") {
        if (f.owner !== a.permissionId)
          return err(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
        this.files.delete(f.id);
        this.change(f.id);
        return { status: 204, body: undefined };
      }
    }
    const permMatch = p.match(/^\/drive\/v3\/files\/([^/]+)\/permissions(?:\/([^/]+))?$/);
    if (permMatch) {
      const mm = permMatch;
      const f = this.files.get(decodeURIComponent(mm[1] as string));
      if (!f || !this.role(a, f)) return err(404, "notFound", "File not found.");
      const pid = mm[2] ? decodeURIComponent(mm[2]) : undefined;
      const owner = this.accounts.find((x) => x.permissionId === f.owner);
      if (m === "GET" && !pid)
        return json(200, {
          permissions: [{ id: f.owner, type: "user", role: "owner", emailAddress: owner?.email }, ...f.perms.map((x) => ({ ...x }))],
        });
      if (!this.canWrite(a, f))
        return err(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
      if (m === "POST" && !pid) {
        const b = JSON.parse(new TextDecoder().decode(this.body(rawBody))) as Perm & { pendingOwner?: boolean };
        const target = this.accounts.find((x) => x.email.toLowerCase() === b.emailAddress.toLowerCase());
        const perm: Perm = {
          id: target?.permissionId ?? `ext${f.perms.length}`,
          type: "user",
          role: b.role,
          emailAddress: b.emailAddress,
          ...(b.pendingOwner ? { pendingOwner: true } : {}),
        };
        f.perms = [...f.perms.filter((x) => x.id !== perm.id), perm];
        this.change(f.id);
        return json(200, perm);
      }
      if (m === "DELETE" && pid) {
        if (pid === f.owner) return err(403, "cannotRemoveOwner", "The owner of a file cannot be removed.");
        f.perms = f.perms.filter((x) => x.id !== pid);
        this.change(f.id);
        return { status: 204, body: undefined };
      }
      if (m === "PATCH" && pid) {
        const b = JSON.parse(new TextDecoder().decode(this.body(rawBody))) as { role?: string; pendingOwner?: boolean };
        if (b.role === "owner") {
          const mine = f.perms.find((x) => x.id === pid);
          if (r.query.get("transferOwnership") !== "true" || pid !== a.permissionId || !mine?.pendingOwner)
            return err(403, "forbidden", "Ownership transfer not allowed.");
          const old = owner as FakeAccount;
          f.perms = [
            ...f.perms.filter((x) => x.id !== pid),
            { id: old.permissionId, type: "user", role: "writer", emailAddress: old.email },
          ];
          f.owner = pid;
        } else {
          f.perms = f.perms.map((x) =>
            x.id === pid
              ? { ...x, ...(b.role ? { role: b.role as Perm["role"] } : {}), ...(b.pendingOwner ? { pendingOwner: true } : {}) }
              : x,
          );
        }
        this.change(f.id);
        return json(200, {});
      }
    }
    if (p === "/drive/v3/changes/startPageToken" && m === "GET") return json(200, { startPageToken: String(this.changes.length + 1) });
    if (p === "/drive/v3/changes" && m === "GET") {
      const from = Number(r.query.get("pageToken"));
      const visible = this.changes
        .filter((c) => c.seq >= from)
        .map((c) => {
          const f = this.files.get(c.fileId);
          const seen = f && !f.appData && this.role(a, f) !== null;
          return seen ? { fileId: c.fileId, removed: false, file: { parents: f.parents } } : { fileId: c.fileId, removed: true };
        })
        .filter((c) => {
          // drive.file: only the account's own files and the picked items are reported (V6d, pessimistic)
          const picked = this.fileScope.get(a.permissionId);
          if (!picked) return true;
          const f = this.files.get(c.fileId);
          return !!f && (f.owner === a.permissionId || picked.has(f.id));
        });
      return json(200, { changes: visible, newStartPageToken: String(this.changes.length + 1) });
    }
    // test hook (not a Drive endpoint): the Google Picker stub of the browser tests reports a pick here
    if (p === "/__fake/pick" && m === "POST") {
      this.grant(a, r.query.get("id") ?? "");
      return json(200, {});
    }
    return err(400, "badRequest", `fake drive: unsupported ${m} ${p}`);
  }
}
