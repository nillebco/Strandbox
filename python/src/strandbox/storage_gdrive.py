"""StorageAdapter over Google Drive REST v3 — a port of `@strandbox/storage-gdrive` with the same behaviour
(docs/proposals/0003-google-drive.md, 0006, 0007).

- Format paths map to real sub-folders of the list folder.
- Names are not unique in Drive: duplicate directories are merged, and among duplicate files the canonical one is
  the earliest created, then the smallest id; the others are reported as conflict copies (FORMAT.md § 10.4).
- Drive has no create-only write and no revision check (capability `create_only` false): create-only is emulated
  with a pre-generated id and a read-after-write check; `rev` is the content MD5, checked before each update.
- Attestation (`lastModifyingUser`) is on by default (FORMAT.md decision 43): `modified_by` carries the email only
  when Drive shows it, and the kernel falls back to the fingerprint for a file whose writer's email is hidden.
- Retries with truncated exponential backoff on 429, 403 rate limits, 5xx and network errors
  (https://developers.google.com/workspace/drive/api/guides/limits).

Endpoints: https://developers.google.com/workspace/drive/api/reference/rest/v3 (files, permissions, about),
uploads: https://developers.google.com/workspace/drive/api/guides/manage-uploads.
The access token only travels in the Authorization header: never in a URL, an error message or a log.
"""

from __future__ import annotations

import contextlib
import json
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from .ids import list_code
from .storage import (
    Capabilities,
    FileMeta,
    FolderRef,
    StorageAccessError,
    StorageConflictError,
    StorageExistsError,
    StorageNotFoundError,
)

DRIVE_API = "https://www.googleapis.com/drive/v3"
DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3"
FOLDER_MIME = "application/vnd.google-apps.folder"
# sub-folders the creator makes up front, so that collaborators do not race on them
LIST_SUBFOLDERS = ("keys", "log", "members", "membership")
FILE_FIELDS = (
    "id,name,mimeType,parents,createdTime,md5Checksum,size,version,trashed,ownedByMe,"
    "lastModifyingUser(permissionId,emailAddress)"
)
RATE_REASONS = {"userRateLimitExceeded", "rateLimitExceeded"}


@dataclass
class HttpResponse:
    status: int
    body: bytes


# (method, url, headers, body) -> response; raises OSError on a network failure
Transport = Callable[[str, str, dict[str, str], bytes | None], HttpResponse]
# returns an OAuth access token; refresh=True after a 401 asks for a new one
TokenProvider = Callable[[bool], str]


class DriveApiError(Exception):
    def __init__(self, status: int, reason: str, message: str):
        super().__init__(f"Drive API {status}{' ' + reason if reason else ''}: {message}")
        self.status = status
        self.reason = reason


def urllib_transport(timeout: float = 60.0) -> Transport:
    """Standard-library HTTPS transport. Error statuses are returned, not raised."""

    def send(method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (https URLs built here only)
                return HttpResponse(r.status, r.read())
        except urllib.error.HTTPError as e:
            return HttpResponse(e.code, e.read())

    return send


def _jitter_ms() -> int:
    return secrets.randbelow(1001)


def _qv(v: str | int | bool) -> str:
    return ("true" if v else "false") if isinstance(v, bool) else str(v)


class DriveHttp:
    """Minimal Drive REST v3 client: token injection, retries with truncated exponential backoff, error mapping."""

    def __init__(
        self,
        get_access_token: TokenProvider,
        transport: Transport | None = None,
        max_retries: int = 5,
        max_backoff_ms: int = 32_000,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self._token = get_access_token
        self._send = transport or urllib_transport()
        self._max = max_retries
        self._cap = max_backoff_ms
        self._sleep = sleep

    @staticmethod
    def build_url(url: str, query: dict[str, Any] | None) -> str:
        q = [(k, v) for k, v in (query or {}).items() if v is not None]
        if not q:
            return url
        return (
            url
            + "?"
            + "&".join(f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(_qv(v), safe='')}" for k, v in q)
        )

    def raw(
        self,
        method: str,
        url: str,
        query: dict[str, Any] | None = None,
        json_body: Any = None,
        body: bytes | None = None,
        content_type: str | None = None,
        what: str = "",
    ) -> bytes:
        """Sends a request and returns the raw body; raises DriveApiError / Storage*Error."""
        full = self.build_url(url, query)
        refreshed = False
        refresh_now = False
        attempt = 0
        while True:
            token = self._token(refresh_now)
            refresh_now = False
            headers = {"Authorization": f"Bearer {token}"}
            data: bytes | None = None
            if json_body is not None:
                headers["Content-Type"] = "application/json; charset=UTF-8"
                data = json.dumps(json_body, separators=(",", ":")).encode()
            elif body is not None:
                headers["Content-Type"] = content_type or "application/octet-stream"
                data = body
            res: HttpResponse | None = None
            try:
                res = self._send(method, full, headers, data)
            except OSError as e:
                # network failure: retried like a 5xx (creates carry a pre-generated id, so a retry cannot duplicate)
                if attempt >= self._max:
                    raise DriveApiError(0, "", "network error") from e
            if res is not None and 200 <= res.status < 300:
                return res.body
            if res is not None:
                reason = ""
                message = f"HTTP {res.status}"
                try:
                    j = json.loads(res.body)
                    err = j.get("error") if isinstance(j, dict) else None
                    if isinstance(err, dict):
                        errors = err.get("errors") or [{}]
                        reason = str(errors[0].get("reason", "")) if isinstance(errors[0], dict) else ""
                        message = str(err.get("message", message))
                except (ValueError, AttributeError, IndexError, TypeError):
                    pass  # non-JSON error body
                if res.status == 401 and not refreshed:
                    refreshed = True
                    refresh_now = True
                    continue
                retryable = res.status == 429 or res.status >= 500 or (res.status == 403 and reason in RATE_REASONS)
                if not retryable or attempt >= self._max:
                    if res.status == 404:
                        raise StorageNotFoundError(what or method)
                    if res.status == 403 and reason not in RATE_REASONS:
                        raise StorageAccessError(f"access denied: {what or method} ({reason or message})")
                    raise DriveApiError(res.status, reason, message)
            self._sleep(min(2**attempt * 1000 + _jitter_ms(), self._cap) / 1000)
            attempt += 1

    def json(self, method: str, url: str, what: str = "", **kw: Any) -> Any:
        b = self.raw(method, url, what=what, **kw)
        return json.loads(b) if b else {}


def qstr(s: str) -> str:
    """Escapes a string literal for the Drive query language (`\\'` and `\\\\`)."""
    return "'" + s.replace("\\", "\\\\").replace("'", "\\'") + "'"


def multipart(meta: Any, data: bytes) -> tuple[bytes, str]:
    """multipart/related body: JSON metadata part, then the media part."""
    boundary = f"strandbox_{secrets.token_hex(12)}"
    head = (
        f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
        f"{json.dumps(meta, separators=(',', ':'))}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n"
    ).encode()
    return head + data + f"\r\n--{boundary}--".encode(), f"multipart/related; boundary={boundary}"


def _created_ms(f: dict[str, Any]) -> int:
    try:
        return int(datetime.fromisoformat(str(f.get("createdTime", "")).replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return 0


def canonical_key(f: dict[str, Any]) -> tuple[int, str]:
    """Canonical order for duplicate names: earliest createdTime, then smallest id."""
    return (_created_ms(f), f["id"])


def _is_workspace_doc(f: dict[str, Any]) -> bool:
    m = f.get("mimeType", "")
    return m.startswith("application/vnd.google-apps.") and m != FOLDER_MIME


def _split(path: str) -> tuple[str, str]:
    d, _, n = path.rpartition("/")
    return d, n


@dataclass
class _Tree:
    dirs: dict[str, list[str]]  # dir path ("" = root) -> ids, canonical first
    files: dict[str, dict[str, Any]]  # file path -> canonical file
    duplicates: list[str]
    ids: set[str]


def drive_folder_name(list_id: str | None) -> str:
    """Default Drive folder name of a list: neutral (no list name) but distinguishable (proposal 0003 § 7)."""
    return f"Strandbox · {list_code(list_id)}" if list_id else "Strandbox list"


def is_legacy_folder_name(folder_name: str, list_names: list[str]) -> bool:
    """Is this a name Strandbox gave a list folder before the list code (so that it may be renamed)? Only the exact
    names "Strandbox list" and "Strandbox – <list name>" for one of the given names; a name the user chose never is."""
    return folder_name == "Strandbox list" or any(
        folder_name == f"Strandbox – {n.strip()[:100] or 'list'}" for n in list_names
    )


def parse_folder_id(s: str) -> str | None:
    """Accepts a Drive folder link (…/folders/<id>…, ?id=<id>) or a bare id (same rule as the web app)."""
    s = s.strip()
    m = re.search(r"/folders/([A-Za-z0-9_-]{10,})", s) or re.search(r"[?&]id=([A-Za-z0-9_-]{10,})", s)
    if m:
        return m.group(1)
    return s if re.fullmatch(r"[A-Za-z0-9_-]{10,}", s) else None


class GDriveAdapter:
    provider = "gdrive"

    def __init__(
        self,
        get_access_token: TokenProvider,
        transport: Transport | None = None,
        attestation: bool = True,
        folder_name: Callable[[str, str | None], str] | None = None,
        parent_id: str | None = None,
        share_message: str | None = None,
        max_retries: int = 5,
        max_backoff_ms: int = 32_000,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.http = DriveHttp(get_access_token, transport, max_retries, max_backoff_ms, sleep)
        self.capabilities = Capabilities(attestation=attestation, access_list=True, create_only=False)
        self._folder_name = folder_name
        self._parent_id = parent_id
        self._share_message = share_message
        self._me: dict[str, str] | None = None
        self._trees: dict[str, _Tree] = {}
        self._id_pool: list[str] = []
        # directory ids per list and path, canonical first; directories are never moved or renamed
        self._dir_ids: dict[str, dict[str, list[str]]] = {}
        self._roots: dict[str, dict[str, Any]] = {}  # metadata of each list folder from the last scan

    def folder(self, folder_id: str) -> FolderRef:
        return FolderRef(self.provider, folder_id)

    # ------------------------------------------------------------------ account and folders

    def account(self) -> dict[str, str]:
        if self._me is None:
            r = self.http.json("GET", f"{DRIVE_API}/about", query={"fields": "user(permissionId,emailAddress)"})
            self._me = {"accountId": r["user"]["permissionId"], "email": r["user"].get("emailAddress", "")}
        return dict(self._me)

    def pick_folder(self) -> FolderRef:
        raise StorageNotFoundError("pick_folder: pass the folder link or id explicitly")

    def create_folder(self, name: str, list_id: str | None = None) -> FolderRef:
        # the folder name is visible to Google and to collaborators: by default it does not use the list name
        folder_name = self._folder_name(name, list_id) if self._folder_name else drive_folder_name(list_id)
        fid = self._create_dir(folder_name, self._parent_id)
        dirs: dict[str, list[str]] = {"": [fid]}
        for sub in LIST_SUBFOLDERS:
            dirs[sub] = [self._create_dir(sub, fid)]
        self._dir_ids[fid] = dirs
        return FolderRef(self.provider, fid)

    def _new_id(self) -> str:
        while not self._id_pool:
            r = self.http.json(
                "GET", f"{DRIVE_API}/files/generateIds", query={"count": 20, "space": "drive", "type": "files"}
            )
            self._id_pool.extend(r["ids"])
        return self._id_pool.pop(0)

    def _create_with_id(self, build: Callable[[str], dict[str, Any]]) -> dict[str, Any]:
        """Creates (with a pre-generated id, so that a retry cannot duplicate it) and returns the new file."""
        fid = self._new_id()
        try:
            return build(fid)
        except DriveApiError as e:
            # a retried create whose first attempt had succeeded: the id is taken, by us
            if e.status == 409 or e.reason == "fileIdInUse":
                return self._meta(fid)
            raise

    def _create_dir(self, name: str, parent: str | None = None) -> str:
        def build(fid: str) -> dict[str, Any]:
            body: dict[str, Any] = {"id": fid, "name": name, "mimeType": FOLDER_MIME}
            if parent:
                body["parents"] = [parent]
            return self.http.json("POST", f"{DRIVE_API}/files", query={"fields": FILE_FIELDS}, json_body=body)

        return self._create_with_id(build)["id"]

    def _meta(self, fid: str) -> dict[str, Any]:
        return self.http.json(
            "GET", f"{DRIVE_API}/files/{urllib.parse.quote(fid, safe='')}", what=fid, query={"fields": FILE_FIELDS}
        )

    def _children(self, parents: list[str], extra: str = "") -> list[dict[str, Any]]:
        """Lists the non-trashed children of several directories (one query per chunk, paginated)."""
        out: list[dict[str, Any]] = []
        for i in range(0, len(parents), 40):
            group = parents[i : i + 40]
            q = f"({' or '.join(f'{qstr(p)} in parents' for p in group)}) and trashed = false"
            if extra:
                q += f" and {extra}"
            page_token: str | None = None
            while True:
                r = self.http.json(
                    "GET",
                    f"{DRIVE_API}/files",
                    query={
                        "q": q,
                        "fields": f"nextPageToken,files({FILE_FIELDS})",
                        "pageSize": 1000,
                        "spaces": "drive",
                        "pageToken": page_token,
                    },
                )
                out.extend(r.get("files") or [])
                page_token = r.get("nextPageToken")
                if not page_token:
                    break
        return out

    def _known_dirs(self, folder: FolderRef) -> dict[str, list[str]]:
        return self._dir_ids.setdefault(folder.id, {"": [folder.id]})

    def known_dirs(self, folder: FolderRef) -> dict[str, list[str]]:
        """Directory ids of a list by path (no content, no name of any file): a client may keep them between runs and
        give them back with `seed_dirs`, so that its next scan lists every known directory in one round."""
        return {p: list(ids) for p, ids in self._known_dirs(folder).items()}

    def seed_dirs(self, folder: FolderRef, dirs: dict[str, list[str]]) -> None:
        """Directory ids from an earlier run (see `known_dirs`). A stale entry costs nothing: a scan drops directories
        that are gone, and finds new ones level by level."""
        known = self._known_dirs(folder)
        for p, ids in dirs.items():
            if isinstance(p, str) and isinstance(ids, list) and ids and all(isinstance(i, str) for i in ids):
                known.setdefault(p, list(ids))

    def _scan(self, folder: FolderRef) -> _Tree:
        """Breadth-first listing of the whole list folder, with the duplicate-name rule applied."""
        # an inaccessible folder lists as empty: check it first so that a removed member gets "not found"
        # every directory known from an earlier scan is listed in the first round, so a scan usually takes two calls
        dir_path: dict[str, str] = {}
        for path, ids in self._known_dirs(folder).items():
            for i in ids:
                dir_path[i] = path
        # the two calls are independent: run them at once, as the TypeScript adapter does (Promise.all)
        with ThreadPoolExecutor(max_workers=1) as pool:
            root_f = pool.submit(self._meta, folder.id)
            first = self._children(list(dir_path))
            root = root_f.result()
        if root.get("trashed") or root.get("mimeType") != FOLDER_MIME:
            raise StorageNotFoundError(folder.id)
        self._roots[folder.id] = root
        tree = _Tree({"": [folder.id]}, {}, [], {folder.id})
        dir_groups: dict[str, list[dict[str, Any]]] = {}
        file_groups: dict[str, list[dict[str, Any]]] = {}
        level = dict(dir_path)
        kids: list[dict[str, Any]] | None = first
        seen: set[str] = set()
        via: dict[str, str] = {}  # item id -> the directory it was listed in
        while level:
            if kids is None:
                kids = self._children(list(level))
            seen.update(level)
            nxt: dict[str, str] = {}
            for k in kids:
                parent = next((p for p in k.get("parents") or [] if p in dir_path), None)
                if parent is None or _is_workspace_doc(k) or k["id"] in tree.ids:
                    continue
                parent_path = dir_path[parent]
                via[k["id"]] = parent
                tree.ids.add(k["id"])
                path = f"{parent_path}/{k['name']}" if parent_path else k["name"]
                g = dir_groups if k.get("mimeType") == FOLDER_MIME else file_groups
                g.setdefault(path, []).append(k)
                if k.get("mimeType") == FOLDER_MIME:
                    dir_path[k["id"]] = path
                    if k["id"] not in seen:
                        nxt[k["id"]] = path
            level = nxt
            kids = None

        def inside(d: str, depth: int = 0) -> bool:
            """Was directory `d` found in this scan, under the list folder? A directory known from an earlier scan
            (or run) that was trashed or moved out of the list is not: it is dropped with what it holds."""
            return d == folder.id or (d in via and depth < 64 and inside(via[d], depth + 1))

        for groups in (dir_groups, file_groups):
            for path in list(groups):
                groups[path] = [x for x in groups[path] if inside(via[x["id"]])]
                if not groups[path]:
                    del groups[path]
        tree.ids = {folder.id} | {i for i in tree.ids if i in via and inside(via[i])}
        for path, ds in dir_groups.items():
            tree.dirs[path] = [d["id"] for d in sorted(ds, key=canonical_key)]
        for path, fs in file_groups.items():
            fs = sorted(fs, key=canonical_key)
            tree.files[path] = fs[0]
            tree.duplicates.extend(f"{path} (duplicate {d['id']})" for d in fs[1:])
        tree.duplicates.sort()
        self._trees[folder.id] = tree
        self._dir_ids[folder.id] = dict(tree.dirs)
        return tree

    def _file_meta(self, path: str, f: dict[str, Any]) -> FileMeta:
        mb = f.get("lastModifyingUser") or {}
        modified_by = None
        if self.capabilities.attestation and mb.get("permissionId"):
            modified_by = {"accountId": mb["permissionId"]}
            if mb.get("emailAddress"):
                modified_by["email"] = mb["emailAddress"]
        rev = f.get("md5Checksum") or f"v{f.get('version', '0')}"
        return FileMeta(path, rev, int(f.get("size", 0) or 0), modified_by)

    def list(self, folder: FolderRef, path: str) -> list[FileMeta]:
        tree = self._scan(folder)
        prefix = "" if path == "" else path if path.endswith("/") else f"{path}/"
        return [self._file_meta(p, f) for p, f in sorted(tree.files.items()) if p.startswith(prefix)]

    def conflict_copies(self, folder: FolderRef) -> list[str]:
        """Non-canonical duplicates found by the last listing (reported by the engine as `conflict copy`)."""
        tree = self._trees.get(folder.id) or self._scan(folder)
        return list(tree.duplicates)

    def _walk_dir(self, folder: FolderRef, d: str, create: bool) -> list[str] | None:
        """Ids of the directory `d` (canonical first), looked up level by level from the deepest known prefix;
        None if it does not exist. With `create`, missing levels are created."""
        known = self._known_dirs(folder)
        parts = d.split("/") if d else []
        depth = len(parts)
        while depth > 0 and "/".join(parts[:depth]) not in known:
            depth -= 1
        ids = known["/".join(parts[:depth])]
        created_parent = False  # a directory created a moment ago by this walk has no children yet
        for i in range(depth, len(parts)):
            q = f"name = {qstr(parts[i])} and mimeType = {qstr(FOLDER_MIME)}"
            ds = [] if created_parent else sorted(self._children(ids, q), key=canonical_key)
            created_parent = False
            if not ds:
                if not create:
                    return None
                self._create_dir(parts[i], ids[0])
                created_parent = True
                # a concurrent creator may have made the same directory: both are merged by every reader anyway
                ds = sorted(self._children(ids, q), key=canonical_key)
            ids = [x["id"] for x in ds]
            known["/".join(parts[: i + 1])] = ids
        return ids

    def _files_named(self, dir_ids: list[str], name: str) -> list[dict[str, Any]]:
        fs = self._children(dir_ids, f"name = {qstr(name)} and mimeType != {qstr(FOLDER_MIME)}")
        return sorted((f for f in fs if not _is_workspace_doc(f)), key=canonical_key)

    def _resolve(self, folder: FolderRef, path: str) -> dict[str, Any] | None:
        tree = self._trees.get(folder.id)
        if tree and path in tree.files:
            return tree.files[path]
        d, n = _split(path)
        dir_ids = self._walk_dir(folder, d, False)
        if not dir_ids:
            return None
        fs = self._files_named(dir_ids, n)
        return fs[0] if fs else None

    def _current(self, folder: FolderRef, path: str) -> dict[str, Any] | None:
        """Fresh metadata of the known file (one call); falls back to a lookup by name if unknown or gone."""
        tree = self._trees.get(folder.id)
        known = tree.files.get(path) if tree else None
        cur: dict[str, Any] | None = None
        if known:
            try:
                cur = self._meta(known["id"])
            except (StorageNotFoundError, StorageAccessError, DriveApiError):
                cur = None
        if not cur or cur.get("trashed"):
            d, n = _split(path)
            dir_ids = self._walk_dir(folder, d, False)
            fs = self._files_named(dir_ids, n) if dir_ids else []
            cur = fs[0] if fs else None
        return cur

    def read(self, folder: FolderRef, path: str) -> bytes:
        f = self._resolve(folder, path)
        if not f:
            raise StorageNotFoundError(path)
        return self.http.raw(
            "GET", f"{DRIVE_API}/files/{urllib.parse.quote(f['id'], safe='')}", query={"alt": "media"}, what=path
        )

    def write(
        self, folder: FolderRef, path: str, data: bytes, if_rev: str | None = None, create_only: bool = False
    ) -> FileMeta:
        d, n = _split(path)
        tree = self._trees.get(folder.id)
        if if_rev is not None and not create_only:
            cur = self._current(folder, path)
            # Drive has no If-Match on files.update: compare the content checksum just before the upload
            if not cur or self._file_meta(path, cur).rev != if_rev:
                raise StorageConflictError(path)
            f = self.http.json(
                "PATCH",
                f"{DRIVE_UPLOAD}/files/{urllib.parse.quote(cur['id'], safe='')}",
                what=path,
                query={"uploadType": "media", "fields": FILE_FIELDS},
                body=data,
                content_type="application/octet-stream",
            )
            if tree:
                tree.files[path] = f
            return self._file_meta(path, f)
        # create-only, emulated: create with a pre-generated id, then verify we are the canonical file
        # (no check before: the check after creation catches an existing file too, it is older so canonical)
        dir_ids = self._walk_dir(folder, d, True)
        assert dir_ids

        def build(fid: str) -> dict[str, Any]:
            body, ctype = multipart(
                {"id": fid, "name": n, "parents": [dir_ids[0]], "mimeType": "application/octet-stream"}, data
            )
            return self.http.json(
                "POST",
                f"{DRIVE_UPLOAD}/files",
                what=path,
                query={"uploadType": "multipart", "fields": FILE_FIELDS},
                body=body,
                content_type=ctype,
            )

        mine = self._create_with_id(build)
        all_ = self._files_named(dir_ids, n)
        if all_ and all_[0]["id"] != mine["id"]:
            with contextlib.suppress(StorageNotFoundError, StorageAccessError, DriveApiError):
                self.http.raw("DELETE", f"{DRIVE_API}/files/{urllib.parse.quote(mine['id'], safe='')}", what=path)
            raise StorageExistsError(path)
        if tree:
            tree.files[path] = mine
        return self._file_meta(path, mine)

    def remove(self, folder: FolderRef, path: str, if_rev: str | None = None) -> None:
        """Only a file's owner may delete it in My Drive (https://developers.google.com/workspace/drive/api/guides/delete):
        own files are deleted for good; files of other users are taken out of the list folder (removeParents,
        https://developers.google.com/workspace/drive/api/guides/ref-roles). Proposal 0006."""
        tree = self._trees.get(folder.id)
        cur = self._current(folder, path)
        if not cur:
            return
        if if_rev is not None and self._file_meta(path, cur).rev != if_rev:
            raise StorageConflictError(path)
        url = f"{DRIVE_API}/files/{urllib.parse.quote(cur['id'], safe='')}"
        if cur.get("ownedByMe"):
            self.http.raw("DELETE", url, what=path)
        else:
            self.http.json(
                "PATCH",
                url,
                what=path,
                query={"removeParents": ",".join(cur.get("parents") or []), "fields": "id"},
                json_body={},
            )
        if tree:
            tree.files.pop(path, None)

    def rename_legacy_folder(self, folder: FolderRef, list_id: str, list_names: list[str]) -> str | None:
        """Gives a list folder still named the old way ("Strandbox list", "Strandbox – <list name>") its neutral name
        `Strandbox · <list code>`, when this account owns it; any other name is the user's and is left alone. Uses the
        folder metadata of the last scan: one request, only when it renames. files.update (`PATCH files/{id}`, body
        `{name}`) accepts drive.file (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update)
        for folders the app created or the user picked (https://developers.google.com/workspace/drive/api/guides/api-specific-auth).
        Returns the new name, or None."""
        root = self._roots.get(folder.id) or self._meta(folder.id)
        if not root.get("ownedByMe") or not is_legacy_folder_name(root.get("name", ""), list_names):
            return None
        name = drive_folder_name(list_id)
        self._roots[folder.id] = self.http.json(
            "PATCH",
            f"{DRIVE_API}/files/{urllib.parse.quote(folder.id, safe='')}",
            what=folder.id,
            query={"fields": FILE_FIELDS},
            json_body={"name": name},
        )
        return name

    def list_folders(self) -> tuple[list[str], list[str]]:
        """For a token with the drive.file scope, which only sees the folders the user picked and what the app created:
        (folders holding a readable `list.json`, other top-level folders it sees without one, e.g. a picked list
        whose files Drive does not extend the pick to)."""
        folders = self._paginate(f"mimeType = {qstr(FOLDER_MIME)} and trashed = false")
        ids = [f["id"] for f in folders]
        if not ids:
            return [], []
        hits = self._children(ids, f"name = {qstr('list.json')} and mimeType != {qstr(FOLDER_MIME)}")
        found = {p for f in hits for p in f.get("parents") or []}
        visible = set(ids)
        roots = [f["id"] for f in folders if not any(p in visible for p in f.get("parents") or [])]
        return [i for i in ids if i in found], [i for i in roots if i not in found]

    def _paginate(self, q: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            r = self.http.json(
                "GET",
                f"{DRIVE_API}/files",
                query={
                    "q": q,
                    "fields": f"nextPageToken,files({FILE_FIELDS})",
                    "pageSize": 1000,
                    "spaces": "drive",
                    "pageToken": page_token,
                },
            )
            out.extend(r.get("files") or [])
            page_token = r.get("nextPageToken")
            if not page_token:
                return out

    # ------------------------------------------------------------------ sharing

    def _permissions(self, folder: FolderRef) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            r = self.http.json(
                "GET",
                f"{DRIVE_API}/files/{urllib.parse.quote(folder.id, safe='')}/permissions",
                what="permissions",
                query={
                    "fields": "nextPageToken,permissions(id,type,role,emailAddress,domain,pendingOwner)",
                    "pageToken": page_token,
                },
            )
            out.extend(r.get("permissions") or [])
            page_token = r.get("nextPageToken")
            if not page_token:
                return out

    def share(self, folder: FolderRef, email: str) -> None:
        if any(
            p.get("type") == "user" and (p.get("emailAddress") or "").lower() == email.lower()
            for p in self._permissions(folder)
        ):
            return
        self.http.json(
            "POST",
            f"{DRIVE_API}/files/{urllib.parse.quote(folder.id, safe='')}/permissions",
            query={"sendNotificationEmail": True, "emailMessage": self._share_message},
            json_body={"role": "writer", "type": "user", "emailAddress": email},
        )

    def unshare(self, folder: FolderRef, email: str) -> None:
        for p in self._permissions(folder):
            if p.get("type") != "user" or p.get("role") == "owner":
                continue
            if (p.get("emailAddress") or "").lower() != email.lower():
                continue
            self.http.raw(
                "DELETE",
                f"{DRIVE_API}/files/{urllib.parse.quote(folder.id, safe='')}/permissions/"
                f"{urllib.parse.quote(p['id'], safe='')}",
            )

    def list_access(self, folder: FolderRef) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []
        for p in self._permissions(folder):
            if p.get("type") in ("user", "group"):
                a = {"accountId": p["id"]}
                if p.get("emailAddress"):
                    a["email"] = p["emailAddress"]
                out.append(a)
            else:
                out.append({"accountId": f"{p.get('type')}:{p['id']}", "email": p.get("domain") or p.get("type", "")})
        return out
