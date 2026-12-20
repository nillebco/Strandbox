/**
 * StorageAdapter over Google Drive REST v3 (docs/proposals/0003-google-drive.md).
 *
 * - Format paths map to real sub-folders of the list folder.
 * - Names are not unique in Drive: duplicate directories are merged, and among duplicate files the canonical one is
 *   the earliest created, then the smallest id; the others are reported as conflict copies (FORMAT.md § 10.4).
 * - Drive has no create-only write and no revision check (capability `createOnly: false`): create-only is emulated
 *   with a pre-generated id and a read-after-write check; `rev` is the content MD5, checked before each update.
 * - Attestation (`lastModifyingUser`) is on by default (FORMAT.md decision 43): `modifiedBy` carries the email only when
 *   Drive shows it, and the kernel falls back to the fingerprint for a file whose writer's email is hidden.
 *
 * Endpoints: https://developers.google.com/workspace/drive/api/reference/rest/v3 (files, permissions, changes, about).
 */
import {
  type AccountRef,
  type AppDataStore,
  type Capabilities,
  type FileMeta,
  type FileRef,
  type FolderRef,
  listCode,
  type StorageAdapter,
  StorageConflictError,
  StorageExistsError,
  StorageNotFoundError,
  type Unsubscribe,
  type WriteCondition,
} from "@strandbox/core";
import { DRIVE_API, DRIVE_UPLOAD, DriveApiError, DriveHttp, type HttpOptions, multipart, qstr } from "./http.js";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Sub-folders the creator makes up front, so that collaborators do not race on them. */
export const LIST_SUBFOLDERS = ["keys", "log", "members", "membership"] as const;
const FILE_FIELDS =
  "id,name,mimeType,parents,createdTime,md5Checksum,size,version,trashed,ownedByMe,lastModifyingUser(permissionId,emailAddress)";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  createdTime?: string;
  md5Checksum?: string;
  size?: string;
  version?: string;
  trashed?: boolean;
  ownedByMe?: boolean;
  lastModifyingUser?: { permissionId?: string; emailAddress?: string };
}
interface Permission {
  id: string;
  type: string;
  role: string;
  emailAddress?: string;
  domain?: string;
  pendingOwner?: boolean;
}

export interface GDriveOptions extends HttpOptions {
  /** Trust `lastModifyingUser` as the author attestation (default true, FORMAT.md decision 43; false = fingerprints only). */
  attestation?: boolean;
  /**
   * Drive folder name for a new list. The folder name is visible to Google and to everyone the folder is shared with,
   * while the list name is encrypted: the default, `Strandbox · <list code>`, does not use it (proposal 0003 § 7).
   */
  folderName?: (listName: string, listId: string | undefined) => string;
  /** Parent folder for new lists (default: My Drive root). */
  parentId?: string;
  /** Lets the user choose a list folder (e.g. Google Picker); returns its file id. */
  pickFolder?: () => Promise<string>;
  /** Message of Drive's share notification email. */
  shareMessage?: string;
  /** Poll interval of watch() in ms (default 5000) and an optional gate (e.g. page visible). */
  pollIntervalMs?: number;
  pollWhile?: () => boolean;
}

interface ChangePage {
  changes?: { fileId?: string; removed?: boolean; file?: { parents?: string[] } }[];
  nextPageToken?: string;
  newStartPageToken?: string;
}
interface Tree {
  /** dir path ("" = root) → ids, canonical first. */
  dirs: Map<string, string[]>;
  /** file path → canonical file. */
  files: Map<string, DriveFile>;
  duplicates: string[];
  ids: Set<string>;
}

/** Default Drive folder name of a list: neutral (no list name) but distinguishable (proposal 0003 § 7). */
export const driveFolderName = (listId: string | undefined): string => (listId ? `Strandbox · ${listCode(listId)}` : "Strandbox list");
/**
 * Is this folder name one Strandbox gave a list folder before the list code (so that it may be renamed)? Only the
 * exact names: "Strandbox list" (adapter default) and "Strandbox – <list name>" (web app, 2026-12-20) for one of
 * the given names of the list. A name the user chose never matches.
 */
export function isLegacyFolderName(folderName: string, listNames: string[]): boolean {
  return folderName === "Strandbox list" || listNames.some((n) => folderName === `Strandbox – ${n.trim().slice(0, 100) || "list"}`);
}
const t = (f: DriveFile) => Date.parse(f.createdTime ?? "") || 0;
/** Canonical order for duplicate names: earliest createdTime, then smallest id. */
export const canonicalOrder = (a: DriveFile, b: DriveFile): number => t(a) - t(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const isWorkspaceDoc = (f: DriveFile) => f.mimeType.startsWith("application/vnd.google-apps.") && f.mimeType !== FOLDER_MIME;
const splitPath = (p: string) => {
  const i = p.lastIndexOf("/");
  return i < 0 ? { dir: "", name: p } : { dir: p.slice(0, i), name: p.slice(i + 1) };
};
const chunks = <T>(a: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
};

export class GDriveAdapter implements StorageAdapter {
  readonly provider = "gdrive" as const;
  readonly capabilities: Capabilities;
  readonly http: DriveHttp;
  private me: { accountId: string; email: string } | null = null;
  private trees = new Map<string, Tree>();
  private idPool: string[] = [];
  private changeTokens = new Map<string, string>();
  /** Directory ids per list and path, canonical first. Directories are never moved or renamed, so ids stay valid. */
  private dirIds = new Map<string, Map<string, string[]>>();
  /** Metadata of each list folder from the last scan (name, ownership). */
  private roots = new Map<string, DriveFile>();

  constructor(private readonly o: GDriveOptions) {
    this.http = new DriveHttp(o);
    this.capabilities = { attestation: o.attestation ?? true, accessList: true, createOnly: false };
  }

  // ------------------------------------------------------------------ account and folders

  async account(): Promise<{ accountId: string; email: string }> {
    if (!this.me) {
      const r = await this.http.json<{ user: { permissionId: string; emailAddress?: string } }>({
        method: "GET",
        url: `${DRIVE_API}/about`,
        query: { fields: "user(permissionId,emailAddress)" },
      });
      this.me = { accountId: r.user.permissionId, email: r.user.emailAddress ?? "" };
    }
    return this.me;
  }

  async pickFolder(): Promise<FolderRef> {
    if (!this.o.pickFolder) throw new Error("no folder picker configured");
    return { provider: "gdrive", id: await this.o.pickFolder() };
  }

  async createFolder(name: string, hints: { listId?: string } = {}): Promise<FolderRef> {
    const id = await this.createDir(this.o.folderName?.(name, hints.listId) ?? driveFolderName(hints.listId), this.o.parentId);
    const subs = await Promise.all(LIST_SUBFOLDERS.map((sub) => this.createDir(sub, id)));
    const dirs = new Map<string, string[]>([["", [id]]]);
    for (const [i, sub] of LIST_SUBFOLDERS.entries()) dirs.set(sub, [subs[i] as string]);
    this.dirIds.set(id, dirs);
    return { provider: "gdrive", id };
  }

  private idRefill: Promise<void> | null = null;
  private async newId(): Promise<string> {
    while (!this.idPool.length) {
      this.idRefill ??= this.http
        .json<{ ids: string[] }>({
          method: "GET",
          url: `${DRIVE_API}/files/generateIds`,
          query: { count: 20, space: "drive", type: "files" },
        })
        .then((r) => {
          this.idPool.push(...r.ids);
        })
        .finally(() => {
          this.idRefill = null;
        });
      await this.idRefill;
    }
    return this.idPool.shift() as string;
  }

  /** Creates (with a pre-generated id, so that a retry cannot duplicate it) and returns the new file. */
  private async createWithId(build: (id: string) => Promise<DriveFile>): Promise<DriveFile> {
    const id = await this.newId();
    try {
      return await build(id);
    } catch (e) {
      // a retried create whose first attempt had succeeded: the id is taken, by us
      if (e instanceof DriveApiError && (e.status === 409 || e.reason === "fileIdInUse")) return this.meta(id);
      throw e;
    }
  }

  private async createDir(name: string, parent?: string): Promise<string> {
    const f = await this.createWithId((id) =>
      this.http.json<DriveFile>({
        method: "POST",
        url: `${DRIVE_API}/files`,
        query: { fields: FILE_FIELDS },
        json: { id, name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) },
      }),
    );
    return f.id;
  }

  private meta(id: string): Promise<DriveFile> {
    return this.http.json<DriveFile>(
      { method: "GET", url: `${DRIVE_API}/files/${encodeURIComponent(id)}`, query: { fields: FILE_FIELDS } },
      id,
    );
  }

  /** Lists the non-trashed children of several directories (one query per chunk, paginated). */
  private async children(parents: string[], extra = ""): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    for (const group of chunks(parents, 40)) {
      const q = `(${group.map((p) => `${qstr(p)} in parents`).join(" or ")}) and trashed = false${extra ? ` and ${extra}` : ""}`;
      let pageToken: string | undefined;
      do {
        const r = await this.http.json<{ files?: DriveFile[]; nextPageToken?: string }>({
          method: "GET",
          url: `${DRIVE_API}/files`,
          query: { q, fields: `nextPageToken,files(${FILE_FIELDS})`, pageSize: 1000, spaces: "drive", pageToken },
        });
        out.push(...(r.files ?? []));
        pageToken = r.nextPageToken;
      } while (pageToken);
    }
    return out;
  }

  /** Breadth-first listing of the whole list folder, with the duplicate-name rule applied. */
  private async scan(folder: FolderRef): Promise<Tree> {
    // an inaccessible folder lists as empty: check it first so that a removed member gets "not found", not "empty"
    // every directory known from an earlier scan is listed in the first round, so a scan usually takes two calls
    const dirPath = new Map<string, string>(); // dir id → its path
    for (const [path, ids] of this.knownDirs(folder)) for (const id of ids) dirPath.set(id, path);
    const [root, first] = await Promise.all([this.meta(folder.id), this.children([...dirPath.keys()])]);
    if (root.trashed || root.mimeType !== FOLDER_MIME) throw new StorageNotFoundError(folder.id);
    this.roots.set(folder.id, root);
    const tree: Tree = { dirs: new Map([["", [folder.id]]]), files: new Map(), duplicates: [], ids: new Set([folder.id]) };
    const dirGroups = new Map<string, DriveFile[]>();
    const fileGroups = new Map<string, DriveFile[]>();
    let level = dirPath;
    let kids: DriveFile[] | null = first;
    const seen = new Set<string>();
    const via = new Map<string, string>(); // item id → the directory it was listed in
    while (level.size) {
      kids ??= await this.children([...level.keys()]);
      for (const id of level.keys()) seen.add(id);
      const next = new Map<string, string>();
      for (const k of kids) {
        const parent = (k.parents ?? []).find((p) => dirPath.has(p));
        if (parent === undefined || isWorkspaceDoc(k) || tree.ids.has(k.id)) continue;
        const parentPath = dirPath.get(parent) as string;
        via.set(k.id, parent);
        tree.ids.add(k.id);
        const path = parentPath ? `${parentPath}/${k.name}` : k.name;
        const g = k.mimeType === FOLDER_MIME ? dirGroups : fileGroups;
        g.set(path, [...(g.get(path) ?? []), k]);
        if (k.mimeType === FOLDER_MIME) {
          dirPath.set(k.id, path);
          if (!seen.has(k.id)) next.set(k.id, path);
        }
      }
      level = next;
      kids = null;
    }
    // a directory known from an earlier scan that was trashed or moved out of the list is not found under the list
    // folder in this one: it is dropped with what it holds
    const inside = (d: string, depth = 0): boolean =>
      d === folder.id || (via.has(d) && depth < 64 && inside(via.get(d) as string, depth + 1));
    for (const groups of [dirGroups, fileGroups])
      for (const [path, xs] of groups) {
        const kept = xs.filter((x) => inside(via.get(x.id) as string));
        if (kept.length) groups.set(path, kept);
        else groups.delete(path);
      }
    tree.ids = new Set([folder.id, ...[...tree.ids].filter((i) => via.has(i) && inside(via.get(i) as string))]);
    for (const [path, ds] of dirGroups) {
      ds.sort(canonicalOrder);
      tree.dirs.set(
        path,
        ds.map((d) => d.id),
      );
    }
    for (const [path, fs] of fileGroups) {
      fs.sort(canonicalOrder);
      tree.files.set(path, fs[0] as DriveFile);
      for (const dup of fs.slice(1)) tree.duplicates.push(`${path} (duplicate ${dup.id})`);
    }
    tree.duplicates.sort();
    this.trees.set(folder.id, tree);
    this.dirIds.set(folder.id, new Map(tree.dirs));
    return tree;
  }

  private fileMeta(path: string, f: DriveFile): FileMeta {
    const mb = f.lastModifyingUser;
    return {
      path,
      rev: f.md5Checksum ?? `v${f.version ?? "0"}`,
      size: Number(f.size ?? 0),
      ...(this.capabilities.attestation && mb?.permissionId
        ? { modifiedBy: { accountId: mb.permissionId, ...(mb.emailAddress ? { email: mb.emailAddress } : {}) } }
        : {}),
    };
  }

  async list(folder: FolderRef, path: string): Promise<FileMeta[]> {
    const tree = await this.scan(folder);
    const prefix = path === "" ? "" : path.endsWith("/") ? path : `${path}/`;
    return [...tree.files]
      .filter(([p]) => p.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([p, f]) => this.fileMeta(p, f));
  }

  /** Non-canonical duplicates found by the last listing (reported by the engine as `conflict copy`). */
  async conflictCopies(folder: FolderRef): Promise<string[]> {
    return [...(this.trees.get(folder.id) ?? (await this.scan(folder))).duplicates];
  }

  /** Ids of the directory `dir` (canonical first), looked up level by level; null if it does not exist. */
  private knownDirs(folder: FolderRef): Map<string, string[]> {
    let m = this.dirIds.get(folder.id);
    if (!m) {
      m = new Map([["", [folder.id]]]);
      this.dirIds.set(folder.id, m);
    }
    return m;
  }

  /**
   * Ids of the directory `dir` (canonical first), looked up level by level from the deepest known prefix;
   * null if it does not exist. With `create`, missing levels are created.
   */
  private async walkDir(folder: FolderRef, dir: string, create: boolean): Promise<string[] | null> {
    const known = this.knownDirs(folder);
    const parts = dir === "" ? [] : dir.split("/");
    let depth = parts.length;
    while (depth > 0 && !known.has(parts.slice(0, depth).join("/"))) depth--;
    let ids = known.get(parts.slice(0, depth).join("/")) as string[];
    // a directory created a moment ago by this walk has no children yet: skip the lookup in it
    let createdParent = false;
    for (let i = depth; i < parts.length; i++) {
      const part = parts[i] as string;
      const q = `name = ${qstr(part)} and mimeType = ${qstr(FOLDER_MIME)}`;
      let ds = createdParent ? [] : (await this.children(ids, q)).sort(canonicalOrder);
      createdParent = false;
      if (!ds.length) {
        if (!create) return null;
        await this.createDir(part, ids[0]);
        createdParent = true;
        // a concurrent creator may have made the same directory: both are merged by every reader anyway
        ds = (await this.children(ids, q)).sort(canonicalOrder);
      }
      ids = ds.map((d) => d.id);
      known.set(parts.slice(0, i + 1).join("/"), ids);
    }
    return ids;
  }

  private findDir(folder: FolderRef, dir: string): Promise<string[] | null> {
    return this.walkDir(folder, dir, false);
  }

  private async ensureDir(folder: FolderRef, dir: string): Promise<string[]> {
    return (await this.walkDir(folder, dir, true)) as string[];
  }

  private async filesNamed(dirIds: string[], name: string): Promise<DriveFile[]> {
    return (await this.children(dirIds, `name = ${qstr(name)} and mimeType != ${qstr(FOLDER_MIME)}`))
      .filter((f) => !isWorkspaceDoc(f))
      .sort(canonicalOrder);
  }

  private async resolve(folder: FolderRef, path: string): Promise<DriveFile | null> {
    const cached = this.trees.get(folder.id)?.files.get(path);
    if (cached) return cached;
    const { dir, name } = splitPath(path);
    const dirIds = await this.findDir(folder, dir);
    return dirIds ? ((await this.filesNamed(dirIds, name))[0] ?? null) : null;
  }

  async read(file: FileRef): Promise<Uint8Array> {
    const f = await this.resolve(file.folder, file.path);
    if (!f) throw new StorageNotFoundError(file.path);
    return this.http.raw({ method: "GET", url: `${DRIVE_API}/files/${encodeURIComponent(f.id)}`, query: { alt: "media" } }, file.path);
  }

  async write(folder: FolderRef, path: string, data: Uint8Array, cond?: string | WriteCondition): Promise<FileMeta> {
    const ifRev = typeof cond === "string" ? cond : cond && "ifRev" in cond ? cond.ifRev : undefined;
    const { dir, name } = splitPath(path);
    const tree = this.trees.get(folder.id);
    if (ifRev !== undefined) {
      // fresh metadata of the known file (one call); fall back to a lookup by name if it is unknown or gone
      const known = tree?.files.get(path);
      let cur: DriveFile | undefined = known ? await this.meta(known.id).catch(() => undefined) : undefined;
      if (!cur || cur.trashed) {
        const dirIds = await this.findDir(folder, dir);
        cur = dirIds ? (await this.filesNamed(dirIds, name))[0] : undefined;
      }
      // Drive has no If-Match on files.update: compare the content checksum just before the upload
      if (!cur || this.fileMeta(path, cur).rev !== ifRev) throw new StorageConflictError(path);
      const f = await this.http.json<DriveFile>(
        {
          method: "PATCH",
          url: `${DRIVE_UPLOAD}/files/${encodeURIComponent(cur.id)}`,
          query: { uploadType: "media", fields: FILE_FIELDS },
          body: data,
          contentType: "application/octet-stream",
        },
        path,
      );
      tree?.files.set(path, f);
      return this.fileMeta(path, f);
    }
    // create-only, emulated: check, create with a pre-generated id, then verify we are the canonical file
    // no check before: the check after creation catches an existing file too (it is older, so canonical)
    const dirIds = await this.ensureDir(folder, dir);
    const mine = await this.createWithId((id) => {
      const { body, contentType } = multipart({ id, name, parents: [dirIds[0]], mimeType: "application/octet-stream" }, data);
      return this.http.json<DriveFile>(
        { method: "POST", url: `${DRIVE_UPLOAD}/files`, query: { uploadType: "multipart", fields: FILE_FIELDS }, body, contentType },
        path,
      );
    });
    const all = await this.filesNamed(dirIds, name);
    if (all[0] && all[0].id !== mine.id) {
      await this.http.raw({ method: "DELETE", url: `${DRIVE_API}/files/${encodeURIComponent(mine.id)}` }, path).catch(() => undefined);
      throw new StorageExistsError(path);
    }
    tree?.files.set(path, mine);
    return this.fileMeta(path, mine);
  }

  /**
   * Only a file's owner may delete it in My Drive (https://developers.google.com/workspace/drive/api/guides/delete):
   * own files are deleted for good (files.delete, which drops their revisions too); files of other users are taken
   * out of the list folder (files.update with removeParents; owners and writers may "remove items from the My Drive
   * folder", https://developers.google.com/workspace/drive/api/guides/ref-roles). To verify on real Drive: that the
   * file then stops inheriting the folder's sharing (proposal 0006).
   */
  async remove(folder: FolderRef, path: string, cond?: { ifRev: string }): Promise<void> {
    const { dir, name } = splitPath(path);
    const tree = this.trees.get(folder.id);
    const known = tree?.files.get(path);
    let cur: DriveFile | undefined = known ? await this.meta(known.id).catch(() => undefined) : undefined;
    if (!cur || cur.trashed) {
      const dirIds = await this.findDir(folder, dir);
      cur = dirIds ? (await this.filesNamed(dirIds, name))[0] : undefined;
    }
    if (!cur) return;
    if (cond && this.fileMeta(path, cur).rev !== cond.ifRev) throw new StorageConflictError(path);
    if (cur.ownedByMe) await this.http.raw({ method: "DELETE", url: `${DRIVE_API}/files/${encodeURIComponent(cur.id)}` }, path);
    else
      await this.http.json<DriveFile>(
        {
          method: "PATCH",
          url: `${DRIVE_API}/files/${encodeURIComponent(cur.id)}`,
          query: { removeParents: (cur.parents ?? []).join(","), fields: "id" },
          json: {},
        },
        path,
      );
    tree?.files.delete(path);
  }

  /**
   * Gives a list folder still named the old way (`isLegacyFolderName`: "Strandbox list" or "Strandbox – <list name>")
   * its neutral name `Strandbox · <list code>`, when this account owns the folder; any other name is the user's and
   * is left alone. Uses the folder metadata of the last scan, so it costs one request only when it renames.
   * files.update (`PATCH /drive/v3/files/{id}`, body `{name}`) accepts the drive.file scope
   * (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update), which covers the folders
   * this app created or the user picked (https://developers.google.com/workspace/drive/api/guides/api-specific-auth);
   * `name` is writable (https://developers.google.com/workspace/drive/api/reference/rest/v3/files).
   * Returns the new name, or null when nothing was renamed.
   */
  async renameLegacyFolder(folder: FolderRef, listId: string, listNames: string[]): Promise<string | null> {
    const root = this.roots.get(folder.id) ?? (await this.meta(folder.id));
    if (!root.ownedByMe || !isLegacyFolderName(root.name, listNames)) return null;
    const name = driveFolderName(listId);
    const f = await this.http.json<DriveFile>(
      { method: "PATCH", url: `${DRIVE_API}/files/${encodeURIComponent(folder.id)}`, query: { fields: FILE_FIELDS }, json: { name } },
      folder.id,
    );
    this.roots.set(folder.id, f);
    return name;
  }

  // ------------------------------------------------------------------ sharing

  private async permissions(folder: FolderRef): Promise<Permission[]> {
    const out: Permission[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.http.json<{ permissions?: Permission[]; nextPageToken?: string }>(
        {
          method: "GET",
          url: `${DRIVE_API}/files/${encodeURIComponent(folder.id)}/permissions`,
          query: { fields: "nextPageToken,permissions(id,type,role,emailAddress,domain,pendingOwner)", pageToken },
        },
        "permissions",
      );
      out.push(...(r.permissions ?? []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  async share(folder: FolderRef, email: string): Promise<void> {
    const existing = (await this.permissions(folder)).find(
      (p) => p.type === "user" && p.emailAddress?.toLowerCase() === email.toLowerCase(),
    );
    if (existing) return;
    await this.http.json({
      method: "POST",
      url: `${DRIVE_API}/files/${encodeURIComponent(folder.id)}/permissions`,
      query: { sendNotificationEmail: true, emailMessage: this.o.shareMessage },
      json: { role: "writer", type: "user", emailAddress: email },
    });
  }

  async unshare(folder: FolderRef, email: string): Promise<void> {
    for (const p of await this.permissions(folder)) {
      if (p.type !== "user" || p.role === "owner" || p.emailAddress?.toLowerCase() !== email.toLowerCase()) continue;
      await this.http.raw({
        method: "DELETE",
        url: `${DRIVE_API}/files/${encodeURIComponent(folder.id)}/permissions/${encodeURIComponent(p.id)}`,
      });
    }
  }

  async listAccess(folder: FolderRef): Promise<AccountRef[]> {
    return (await this.permissions(folder)).map((p) =>
      p.type === "user" || p.type === "group"
        ? { accountId: p.id, ...(p.emailAddress ? { email: p.emailAddress } : {}) }
        : { accountId: `${p.type}:${p.id}`, email: p.domain ?? p.type },
    );
  }

  /** Email of the Drive owner of the list folder, if visible. */
  async folderOwner(folder: FolderRef): Promise<string | null> {
    return (await this.permissions(folder)).find((p) => p.role === "owner")?.emailAddress ?? null;
  }

  /**
   * Drive ownership transfer, step 1 (current owner): marks `email` as pending owner of the folder.
   * https://developers.google.com/workspace/drive/api/guides/transfer-file
   */
  async offerOwnership(folder: FolderRef, email: string): Promise<void> {
    const p = (await this.permissions(folder)).find((x) => x.type === "user" && x.emailAddress?.toLowerCase() === email.toLowerCase());
    const base = `${DRIVE_API}/files/${encodeURIComponent(folder.id)}/permissions`;
    if (p)
      await this.http.json({ method: "PATCH", url: `${base}/${encodeURIComponent(p.id)}`, json: { role: "writer", pendingOwner: true } });
    else
      await this.http.json({ method: "POST", url: base, json: { role: "writer", type: "user", emailAddress: email, pendingOwner: true } });
  }

  /** Is the signed-in account a pending owner of the folder? */
  async isPendingOwner(folder: FolderRef): Promise<boolean> {
    const me = await this.account();
    return (await this.permissions(folder)).some((p) => p.id === me.accountId && p.pendingOwner === true);
  }

  /** Drive ownership transfer, step 2 (prospective owner): accepts the ownership of the folder. */
  async acceptOwnership(folder: FolderRef): Promise<void> {
    const me = await this.account();
    await this.http.json({
      method: "PATCH",
      url: `${DRIVE_API}/files/${encodeURIComponent(folder.id)}/permissions/${encodeURIComponent(me.accountId)}`,
      query: { transferOwnership: true },
      json: { role: "owner" },
    });
  }

  // ------------------------------------------------------------------ changes

  /**
   * One poll of changes.list (https://developers.google.com/workspace/drive/api/guides/manage-changes).
   * Returns true when a change concerns a file or directory of the list. The first call only takes the start token.
   */
  async pollChanges(folder: FolderRef): Promise<boolean> {
    const token = this.changeTokens.get(folder.id);
    if (!token) {
      const r = await this.http.json<{ startPageToken: string }>({ method: "GET", url: `${DRIVE_API}/changes/startPageToken` });
      this.changeTokens.set(folder.id, r.startPageToken);
      return false;
    }
    const tree = this.trees.get(folder.id) ?? (await this.scan(folder));
    let hit = false;
    let cur: string = token;
    for (;;) {
      const r: ChangePage = await this.http.json<ChangePage>({
        method: "GET",
        url: `${DRIVE_API}/changes`,
        query: {
          pageToken: cur,
          includeRemoved: true,
          restrictToMyDrive: false,
          spaces: "drive",
          pageSize: 1000,
          fields: "nextPageToken,newStartPageToken,changes(fileId,removed,file(parents))",
        },
      });
      for (const c of r.changes ?? [])
        if ((c.fileId && tree.ids.has(c.fileId)) || (c.file?.parents ?? []).some((p) => tree.ids.has(p))) hit = true;
      if (r.nextPageToken) cur = r.nextPageToken;
      else {
        cur = r.newStartPageToken ?? cur;
        break;
      }
    }
    this.changeTokens.set(folder.id, cur);
    return hit;
  }

  watch(folder: FolderRef, onChange: () => void): Unsubscribe | null {
    let stopped = false;
    let busy = false;
    const tick = async () => {
      if (stopped || busy || (this.o.pollWhile && !this.o.pollWhile())) return;
      busy = true;
      try {
        if (await this.pollChanges(folder)) onChange();
      } catch {
        // transient: next tick retries (no details logged)
      } finally {
        busy = false;
      }
    };
    void tick();
    const h = setInterval(() => void tick(), this.o.pollIntervalMs ?? 5000);
    return () => {
      stopped = true;
      clearInterval(h);
    };
  }

  // ------------------------------------------------------------------ app data (encrypted identity backup)

  /** Files in the hidden appDataFolder (scope drive.appdata). */
  appData(): AppDataStore {
    const find = async (name: string) => {
      const r = await this.http.json<{ files?: DriveFile[] }>({
        method: "GET",
        url: `${DRIVE_API}/files`,
        query: { q: `name = ${qstr(name)} and trashed = false`, spaces: "appDataFolder", fields: `files(${FILE_FIELDS})` },
      });
      return (r.files ?? []).sort(canonicalOrder)[0] ?? null;
    };
    return {
      read: async (name) => {
        const f = await find(name);
        return f ? this.http.raw({ method: "GET", url: `${DRIVE_API}/files/${encodeURIComponent(f.id)}`, query: { alt: "media" } }) : null;
      },
      write: async (name, data) => {
        const f = await find(name);
        if (f) {
          await this.http.json({
            method: "PATCH",
            url: `${DRIVE_UPLOAD}/files/${encodeURIComponent(f.id)}`,
            query: { uploadType: "media" },
            body: data,
          });
          return;
        }
        const { body, contentType } = multipart({ name, parents: ["appDataFolder"], mimeType: "application/octet-stream" }, data);
        await this.http.json({ method: "POST", url: `${DRIVE_UPLOAD}/files`, query: { uploadType: "multipart" }, body, contentType });
      },
    };
  }
}
