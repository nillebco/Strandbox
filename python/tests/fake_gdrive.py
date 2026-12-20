"""In-memory fake of the subset of Drive REST v3 used by GDriveAdapter, as a transport. Test-only.

A port of packages/storage-gdrive/src/fake.ts with the same semantics: names not unique in a folder, no
create-only, no If-Match, creator-owned files, access inherited from folder permissions, lastModifyingUser,
md5Checksum. Both fakes read and write the same JSON dump (`dump()` / `FakeDrive.load()`), so a TypeScript client
and a Python client can work on the same state in turn. Hooks let tests inject rate limits and concurrent writers.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from strandbox.storage_gdrive import HttpResponse

FOLDER = "application/vnd.google-apps.folder"
START_CLOCK = int(datetime(2026, 12, 20, 10, 0, 0, tzinfo=UTC).timestamp() * 1000)


@dataclass
class FakeAccount:
    permission_id: str
    email: str
    token: str
    email_visible: bool = True


@dataclass
class FakeFile:
    id: str
    name: str
    mime_type: str
    parents: list[str]
    created_time: str
    data: bytes
    owner: str
    last_modifier: str
    version: int = 1
    trashed: bool = False
    perms: list[dict[str, Any]] = field(default_factory=list)
    app_data: bool = False


@dataclass
class FakeRequest:
    method: str
    path: str
    query: dict[str, str]
    account: FakeAccount | None


def _json(status: int, body: Any) -> tuple[int, Any]:
    return status, body


def _err(status: int, reason: str, message: str) -> tuple[int, Any]:
    return status, {"error": {"code": status, "message": message, "errors": [{"reason": reason}]}}


def _iso(ms: int) -> str:
    return datetime.fromtimestamp(ms // 1000, UTC).strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


class FakeDrive:
    def __init__(self) -> None:
        self.accounts: list[FakeAccount] = []
        self.files: dict[str, FakeFile] = {}
        self.changes: list[dict[str, Any]] = []
        self.clock = START_CLOCK
        self.id_counter = 0
        self.calls: list[str] = []
        self._lock = threading.RLock()
        # called before every request; returning (status, body) short-circuits it (rate limits, failures)
        self.before: Callable[[FakeRequest], tuple[int, Any] | None] | None = None
        # called after a successful file creation (lets a test add a concurrent duplicate)
        self.after_create: Callable[[FakeFile], None] | None = None
        # tokens limited to the drive.file scope (Python-only extension, not in the dump): token -> granted file ids
        self.drive_file_tokens: dict[str, tuple[FakeAccount, set[str]]] = {}
        # undocumented on real Drive (proposal 0003, item 2): does picking a folder grant the files others wrote in it?
        self.picked_folder_grants_children = False
        self._limit: set[str] | None = None

    # ---------------------------------------------------------------- dump / load (shared with fake.ts)

    def dump(self) -> dict[str, Any]:
        return {
            "v": 1,
            "accounts": [
                {"permissionId": a.permission_id, "email": a.email, "token": a.token, "emailVisible": a.email_visible}
                for a in self.accounts
            ],
            "files": [
                {
                    "id": f.id,
                    "name": f.name,
                    "mimeType": f.mime_type,
                    "parents": f.parents,
                    "createdTime": f.created_time,
                    "data": base64.b64encode(f.data).decode(),
                    "owner": f.owner,
                    "lastModifier": f.last_modifier,
                    "version": f.version,
                    "trashed": f.trashed,
                    "perms": f.perms,
                    "appData": f.app_data,
                }
                for f in self.files.values()
            ],
            "changes": self.changes,
            "clock": self.clock,
            "idCounter": self.id_counter,
        }

    @classmethod
    def load(cls, d: dict[str, Any]) -> FakeDrive:
        if d.get("v") != 1:
            raise ValueError("fake drive dump: unknown version")
        fd = cls()
        fd.accounts = [FakeAccount(a["permissionId"], a["email"], a["token"], a["emailVisible"]) for a in d["accounts"]]
        for f in d["files"]:
            fd.files[f["id"]] = FakeFile(
                f["id"],
                f["name"],
                f["mimeType"],
                list(f["parents"]),
                f["createdTime"],
                base64.b64decode(f["data"]),
                f["owner"],
                f["lastModifier"],
                f["version"],
                f["trashed"],
                [dict(p) for p in f["perms"]],
                f["appData"],
            )
        fd.changes = [dict(c) for c in d["changes"]]
        fd.clock = d["clock"]
        fd.id_counter = d["idCounter"]
        return fd

    # ---------------------------------------------------------------- setup

    def add_account(self, email: str, email_visible: bool = True) -> FakeAccount:
        n = len(self.accounts) + 1
        a = FakeAccount(f"perm{n}{'0' * 10}", email, f"token-{n}", email_visible)
        self.accounts.append(a)
        return a

    def account(self, email: str) -> FakeAccount:
        return next(a for a in self.accounts if a.email == email)

    def _now(self) -> str:
        self.clock += 1000
        return _iso(self.clock)

    def new_id(self) -> str:
        self.id_counter += 1
        h = hashlib.sha256(str(self.id_counter).encode()).hexdigest()[:10]
        return f"f{self.id_counter:06d}{h}"

    def _change(self, file_id: str) -> None:
        self.changes.append({"seq": len(self.changes) + 1, "fileId": file_id})

    # ---------------------------------------------------------------- access model

    def add_drive_file_token(self, a: FakeAccount, token: str) -> set[str]:
        """A token of `a` with only the drive.file scope; returns its grant set (what the Picker added)."""
        grants: set[str] = set()
        self.drive_file_tokens[token] = (a, grants)
        return grants

    def _visible_with_drive_file(self, a: FakeAccount, f: FakeFile) -> bool:
        """drive.file: files the app created for this user (every API create here is the app's), and picked items."""
        assert self._limit is not None
        if f.owner == a.permission_id or f.id in self._limit:
            return True
        if self.picked_folder_grants_children:
            seen, todo = set(), list(f.parents)
            while todo:
                pid = todo.pop()
                if pid in self._limit:
                    return True
                if pid not in seen and pid in self.files:
                    seen.add(pid)
                    todo.extend(self.files[pid].parents)
        return False

    def _role(self, a: FakeAccount, f: FakeFile | None, depth: int = 0) -> str | None:
        if f is None or depth > 50:
            return None
        if depth == 0 and self._limit is not None and not self._visible_with_drive_file(a, f):
            return None
        if f.owner == a.permission_id:
            return "owner"
        p = next((x for x in f.perms if x["id"] == a.permission_id), None)
        if p:
            return p["role"]
        for parent in f.parents:
            r = self._role(a, self.files.get(parent), depth + 1)
            if r:
                return "writer" if r == "owner" else r
        return None

    def _can_write(self, a: FakeAccount, f: FakeFile | None) -> bool:
        return self._role(a, f) in ("owner", "writer")

    def _user(self, pid: str, viewer: FakeAccount) -> dict[str, Any]:
        u = next((x for x in self.accounts if x.permission_id == pid), None)
        out: dict[str, Any] = {"permissionId": pid}
        if u and (u.email_visible or u is viewer):
            out["emailAddress"] = u.email
        return out

    def _view(self, f: FakeFile, viewer: FakeAccount) -> dict[str, Any]:
        v: dict[str, Any] = {
            "id": f.id,
            "name": f.name,
            "mimeType": f.mime_type,
            "parents": f.parents,
            "createdTime": f.created_time,
            "version": str(f.version),
            "trashed": f.trashed,
            "ownedByMe": f.owner == viewer.permission_id,
        }
        if f.mime_type != FOLDER:
            v["size"] = str(len(f.data))
            v["md5Checksum"] = hashlib.md5(f.data).hexdigest()  # noqa: S324 (Drive's checksum, not security)
        v["lastModifyingUser"] = self._user(f.last_modifier, viewer)
        return v

    # ---------------------------------------------------------------- direct manipulation (tests)

    def put(
        self, owner: FakeAccount, parent: str, name: str, data: bytes, mime_type: str = "application/octet-stream"
    ) -> FakeFile:
        f = FakeFile(
            self.new_id(), name, mime_type, [parent], self._now(), data, owner.permission_id, owner.permission_id
        )
        self.files[f.id] = f
        self._change(f.id)
        return f

    def find(self, name: str, parent: str | None = None) -> list[FakeFile]:
        return [
            f for f in self.files.values() if f.name == name and not f.trashed and (not parent or parent in f.parents)
        ]

    # ---------------------------------------------------------------- query language

    def _matches(self, q: str, f: FakeFile) -> bool:
        toks = re.findall(r"'(?:[^'\\]|\\.)*'|!=|=|\(|\)|[A-Za-z_]+", q)
        i = 0

        def unq(s: str) -> str:
            return re.sub(r"\\(.)", r"\1", s[1:-1])

        def expr() -> bool:
            nonlocal i
            v = term()
            while i < len(toks) and toks[i] == "or":
                i += 1
                r = term()
                v = v or r
            return v

        def term() -> bool:
            nonlocal i
            v = factor()
            while i < len(toks) and toks[i] == "and":
                i += 1
                r = factor()
                v = v and r
            return v

        def factor() -> bool:
            nonlocal i
            tk = toks[i]
            i += 1
            if tk == "(":
                v = expr()
                i += 1  # ")"
                return v
            if tk.startswith("'"):
                if toks[i] != "in" or toks[i + 1] != "parents":
                    raise ValueError(f"fake drive: unsupported query {q}")
                i += 2
                return unq(tk) in f.parents
            op, val = toks[i], toks[i + 1]
            i += 2
            actual = {"name": f.name, "mimeType": f.mime_type, "trashed": "true" if f.trashed else "false"}.get(tk)
            if actual is None:
                raise ValueError(f"fake drive: unsupported field {tk}")
            expected = unq(val) if val.startswith("'") else val
            return actual == expected if op == "=" else actual != expected

        v = expr()
        if i != len(toks):
            raise ValueError(f"fake drive: trailing query tokens in {q}")
        return v

    # ---------------------------------------------------------------- HTTP

    def transport(self, method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
        # one request at a time: the engine downloads in parallel threads (Drive itself serves them concurrently)
        with self._lock:
            return self._transport(method, url, headers, body)

    def _transport(self, method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
        u = urlsplit(url)
        query = {k: v[0] for k, v in parse_qs(u.query, keep_blank_values=True).items()}
        token = (headers.get("Authorization") or "").removeprefix("Bearer ")
        limited = self.drive_file_tokens.get(token)
        self._limit = limited[1] if limited else None
        acct = limited[0] if limited else next((a for a in self.accounts if a.token == token), None)
        r = FakeRequest(method, u.path, query, acct)
        kind = re.sub(r"/permissions/[^/]+", "/permissions/:pid", re.sub(r"/files/[^/]+", "/files/:id", u.path))
        self.calls.append(f"{method} {kind}")
        res = self.before(r) if self.before else None
        if res is None:
            res = self._route(r, body or b"") if r.account else _err(401, "authError", "Invalid Credentials")
        status, payload = res
        data = payload if isinstance(payload, bytes) else b"" if payload is None else json.dumps(payload).encode()
        return HttpResponse(status, data)

    @staticmethod
    def _parse_multipart(b: bytes) -> tuple[dict[str, Any], bytes]:
        s = b.decode("latin1")
        m = re.match(r"^--([^\r\n]+)\r\n", s)
        assert m
        boundary = m.group(1)
        meta_start = s.index("\r\n\r\n") + 4
        meta_end = s.index(f"\r\n--{boundary}\r\n", meta_start)
        meta = json.loads(b[meta_start:meta_end].decode())
        data_start = s.index("\r\n\r\n", meta_end + 4) + 4
        data_end = s.rindex(f"\r\n--{boundary}--")
        return meta, b[data_start:data_end]

    def _create(self, a: FakeAccount, meta: dict[str, Any], data: bytes) -> tuple[int, Any]:
        fid = meta.get("id") or self.new_id()
        if fid in self.files:
            return _err(409, "fileIdInUse", "The provided file ID is already in use.")
        parents = meta.get("parents") or ["root"]
        app_data = parents[0] == "appDataFolder"
        if not app_data and parents[0] != "root" and not self._can_write(a, self.files.get(parents[0])):
            return _err(404, "notFound", "File not found.")
        f = FakeFile(
            fid,
            meta["name"],
            meta.get("mimeType") or "application/octet-stream",
            [f"appData:{a.permission_id}"] if app_data else list(parents),
            self._now(),
            data,
            a.permission_id,
            a.permission_id,
            app_data=app_data,
        )
        self.files[fid] = f
        self._change(fid)
        if self.after_create:
            self.after_create(f)
        return _json(200, self._view(f, a))

    def _route(self, r: FakeRequest, raw: bytes) -> tuple[int, Any]:
        a = r.account
        assert a
        m, p = r.method, r.path
        if p == "/drive/v3/about" and m == "GET":
            return _json(200, {"user": {"permissionId": a.permission_id, "emailAddress": a.email}})
        if p == "/drive/v3/files/generateIds" and m == "GET":
            n = int(r.query.get("count", "10"))
            return _json(200, {"ids": [self.new_id() for _ in range(n)], "kind": "drive#generatedIds"})
        if p == "/drive/v3/files" and m == "GET":
            q = r.query.get("q", "")
            app_space = r.query.get("spaces") == "appDataFolder"
            hits = [
                f
                for f in self.files.values()
                if (
                    (f.app_data and f.parents[0] == f"appData:{a.permission_id}")
                    if app_space
                    else (not f.app_data and self._role(a, f) is not None)
                )
                and self._matches(q, f)
            ]
            size = int(r.query.get("pageSize", "100"))
            start = int(r.query.get("pageToken") or 0)
            out: dict[str, Any] = {"files": [self._view(f, a) for f in hits[start : start + size]]}
            if start + size < len(hits):
                out["nextPageToken"] = str(start + size)
            return _json(200, out)
        if p == "/drive/v3/files" and m == "POST":
            return self._create(a, json.loads(raw), b"")
        if p == "/upload/drive/v3/files" and m == "POST":
            meta, data = self._parse_multipart(raw)
            return self._create(a, meta, data)
        up = re.fullmatch(r"/upload/drive/v3/files/([^/]+)", p)
        if up and m == "PATCH":
            f = self.files.get(unquote(up.group(1)))
            if not f or f.trashed or (f.owner != a.permission_id if f.app_data else not self._can_write(a, f)):
                return _err(404, "notFound", "File not found.")
            f.data = bytes(raw)
            f.version += 1
            f.last_modifier = a.permission_id
            self._change(f.id)
            return _json(200, self._view(f, a))
        fm = re.fullmatch(r"/drive/v3/files/([^/]+)", p)
        if fm:
            f = self.files.get(unquote(fm.group(1)))
            visible = (
                f is not None
                and not f.trashed
                and (f.owner == a.permission_id if f.app_data else self._role(a, f) is not None)
            )
            if not f or not visible:
                return _err(404, "notFound", "File not found.")
            if m == "GET":
                return (200, bytes(f.data)) if r.query.get("alt") == "media" else _json(200, self._view(f, a))
            if m == "PATCH" and "removeParents" in r.query:
                # removing a file from a folder needs write access to that folder, not ownership of the file
                gone = [x for x in r.query["removeParents"].split(",") if x]
                if not all(pid in f.parents and self._can_write(a, self.files.get(pid)) for pid in gone):
                    return _err(403, "insufficientFilePermissions", "The user does not have sufficient permissions.")
                f.parents = [x for x in f.parents if x not in gone]
                self._change(f.id)
                return _json(200, {"id": f.id})
            if m == "PATCH":
                # metadata update (files.update): only the name is modelled; writers may rename (Drive roles)
                if not self._can_write(a, f):
                    return _err(403, "insufficientFilePermissions", "The user does not have sufficient permissions.")
                b = json.loads(raw or b"{}")
                if isinstance(b.get("name"), str):
                    f.name = b["name"]
                f.version += 1
                self._change(f.id)
                return _json(200, self._view(f, a))
            if m == "DELETE":
                if f.owner != a.permission_id:
                    return _err(403, "insufficientFilePermissions", "The user does not have sufficient permissions.")
                del self.files[f.id]
                self._change(f.id)
                return 204, None
        pm = re.fullmatch(r"/drive/v3/files/([^/]+)/permissions(?:/([^/]+))?", p)
        if pm:
            f = self.files.get(unquote(pm.group(1)))
            if not f or not self._role(a, f):
                return _err(404, "notFound", "File not found.")
            pid = unquote(pm.group(2)) if pm.group(2) else None
            owner = next((x for x in self.accounts if x.permission_id == f.owner), None)
            if m == "GET" and not pid:
                return _json(
                    200,
                    {
                        "permissions": [
                            {
                                "id": f.owner,
                                "type": "user",
                                "role": "owner",
                                **({"emailAddress": owner.email} if owner else {}),
                            },
                            *[dict(x) for x in f.perms],
                        ]
                    },
                )
            if not self._can_write(a, f):
                return _err(403, "insufficientFilePermissions", "The user does not have sufficient permissions.")
            if m == "POST" and not pid:
                b = json.loads(raw)
                target = next((x for x in self.accounts if x.email.lower() == b["emailAddress"].lower()), None)
                perm: dict[str, Any] = {
                    "id": target.permission_id if target else f"ext{len(f.perms)}",
                    "type": "user",
                    "role": b["role"],
                    "emailAddress": b["emailAddress"],
                }
                if b.get("pendingOwner"):
                    perm["pendingOwner"] = True
                f.perms = [x for x in f.perms if x["id"] != perm["id"]] + [perm]
                self._change(f.id)
                return _json(200, perm)
            if m == "DELETE" and pid:
                if pid == f.owner:
                    return _err(403, "cannotRemoveOwner", "The owner of a file cannot be removed.")
                f.perms = [x for x in f.perms if x["id"] != pid]
                self._change(f.id)
                return 204, None
        return _err(400, "badRequest", f"fake drive: unsupported {m} {p}")
