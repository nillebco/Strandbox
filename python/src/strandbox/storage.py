"""Storage interface (mirror of StorageAdapter) and a "local directory" adapter for the POC.

The local directory mimics a provider: list files + metadata under `.meta/`:
- `.meta/acl.json`      : {"owner": accountId, "access": [{"accountId", "email"}]}
- `.meta/files.json`    : {path: {"modifiedBy": {"accountId", "email"}}}  (simulated attestation)
- `.meta/accounts.json` : directory email → accountId (for share/unshare)
A file's rev is the SHA-256 (first 16 hex chars) of its content.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from .primitives import sha256_hex


@dataclass(frozen=True)
class FolderRef:
    provider: str
    id: str


@dataclass
class FileMeta:
    path: str
    rev: str
    size: int
    modified_by: dict[str, str] | None = None


class StorageConflictError(Exception):
    pass


class StorageExistsError(StorageConflictError):
    """Create-only write on a path that already exists."""


class StorageNotFoundError(Exception):
    pass


class StorageAccessError(Exception):
    pass


class StorageAdapter(Protocol):
    provider: str

    def account(self) -> dict[str, str]: ...
    def pick_folder(self) -> FolderRef: ...
    def create_folder(self, name: str) -> FolderRef: ...
    def list(self, folder: FolderRef, path: str) -> list[FileMeta]: ...
    def read(self, folder: FolderRef, path: str) -> bytes: ...
    def write(self, folder: FolderRef, path: str, data: bytes, if_rev: str | None = None) -> FileMeta: ...
    def share(self, folder: FolderRef, email: str) -> None: ...
    def unshare(self, folder: FolderRef, email: str) -> None: ...
    def list_access(self, folder: FolderRef) -> list[dict[str, str]]: ...


def _rev(data: bytes) -> str:
    return sha256_hex(data)[:16]


class LocalDirAdapter:
    """One list = one local directory. `folder.id` = absolute path of the directory."""

    def __init__(self, provider: str, account_id: str, email: str, base: Path | None = None):
        self.provider = provider
        self._acct = {"accountId": account_id, "email": email}
        self._base = base

    def account(self) -> dict[str, str]:
        return dict(self._acct)

    def folder(self, path: Path | str) -> FolderRef:
        return FolderRef(self.provider, str(Path(path).resolve()))

    def pick_folder(self) -> FolderRef:
        raise StorageNotFoundError("pick_folder: pass the folder explicitly on the CLI")

    def create_folder(self, name: str) -> FolderRef:
        if self._base is None:
            raise StorageNotFoundError("no base directory")
        root = (self._base / name).resolve()
        root.mkdir(parents=True, exist_ok=False)
        (root / ".meta").mkdir()
        self._save(root, "acl.json", {"owner": self._acct["accountId"], "access": [self.account()]})
        self._save(root, "files.json", {})
        return FolderRef(self.provider, str(root))

    # ---- metadata
    @staticmethod
    def _load(root: Path, name: str, default: object) -> object:
        p = root / ".meta" / name
        return json.loads(p.read_text("utf-8")) if p.exists() else default

    @staticmethod
    def _save(root: Path, name: str, obj: object) -> None:
        p = root / ".meta" / name
        p.parent.mkdir(exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(obj, indent=1, sort_keys=True, ensure_ascii=False), "utf-8")
        os.replace(tmp, p)

    def _root(self, folder: FolderRef) -> Path:
        root = Path(folder.id)
        if not root.is_dir():
            raise StorageNotFoundError(folder.id)
        acl = self._load(root, "acl.json", None)
        if acl is not None and not any(
            a["accountId"] == self._acct["accountId"]
            for a in acl["access"]  # type: ignore[index]
        ):
            raise StorageAccessError(f"folder {folder.id}")
        return root

    @staticmethod
    def _safe(root: Path, path: str) -> Path:
        p = (root / path).resolve()
        if root.resolve() not in p.parents or path.startswith(".meta"):
            raise StorageAccessError(f"path outside the folder: {path}")
        return p

    # ---- API
    def list(self, folder: FolderRef, path: str) -> list[FileMeta]:
        root = self._root(folder)
        files = self._load(root, "files.json", {})
        out: list[FileMeta] = []
        prefix = "" if path == "" else path.rstrip("/") + "/"
        for p in sorted(root.rglob("*")):
            rel = p.relative_to(root).as_posix()
            if not p.is_file() or rel.startswith(".meta/") or not rel.startswith(prefix):
                continue
            data = p.read_bytes()
            mb = files.get(rel, {}).get("modifiedBy")  # type: ignore[union-attr]
            out.append(FileMeta(rel, _rev(data), len(data), mb))
        return out

    def read(self, folder: FolderRef, path: str) -> bytes:
        p = self._safe(self._root(folder), path)
        if not p.is_file():
            raise StorageNotFoundError(path)
        return p.read_bytes()

    def write(
        self, folder: FolderRef, path: str, data: bytes, if_rev: str | None = None, create_only: bool = False
    ) -> FileMeta:
        root = self._root(folder)
        p = self._safe(root, path)
        cur = _rev(p.read_bytes()) if p.is_file() else None
        if create_only or if_rev is None:
            if cur is not None:
                raise StorageExistsError(path)
        elif cur != if_rev:
            raise StorageConflictError(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, p)
        files = self._load(root, "files.json", {})
        files[path] = {"modifiedBy": self.account()}  # type: ignore[index]
        self._save(root, "files.json", files)
        return FileMeta(path, _rev(data), len(data), self.account())

    def _lookup(self, root: Path, email: str) -> dict[str, str]:
        accounts = self._load(root, "accounts.json", {})
        acct = accounts.get(email.lower())  # type: ignore[union-attr]
        return {"accountId": acct or f"email:{email.lower()}", "email": email}

    def share(self, folder: FolderRef, email: str) -> None:
        root = self._root(folder)
        acl = self._load(root, "acl.json", {"owner": self._acct["accountId"], "access": [self.account()]})
        a = self._lookup(root, email)
        if not any(x["accountId"] == a["accountId"] for x in acl["access"]):  # type: ignore[index]
            acl["access"].append(a)  # type: ignore[index]
        self._save(root, "acl.json", acl)

    def unshare(self, folder: FolderRef, email: str) -> None:
        root = self._root(folder)
        acl = self._load(root, "acl.json", None)
        if acl is None:
            return
        a = self._lookup(root, email)
        acl["access"] = [  # type: ignore[index]
            x
            for x in acl["access"]  # type: ignore[index]
            if x["accountId"] != a["accountId"] or x["accountId"] == acl["owner"]  # type: ignore[index]
        ]
        self._save(root, "acl.json", acl)

    def list_access(self, folder: FolderRef) -> list[dict[str, str]]:
        root = self._root(folder)
        acl = self._load(root, "acl.json", {"access": []})
        return list(acl["access"])  # type: ignore[index]


class LocalStore(Protocol):
    """Local, per-client persistence outside the shared folder (raw signed lines, FORMAT.md § 10.2)."""

    def get(self, key: str) -> bytes | None: ...
    def put(self, key: str, data: bytes) -> None: ...
    def keys(self, prefix: str) -> list[str]: ...


class MemoryStore:
    def __init__(self) -> None:
        self._m: dict[str, bytes] = {}

    def get(self, key: str) -> bytes | None:
        return self._m.get(key)

    def put(self, key: str, data: bytes) -> None:
        self._m[key] = bytes(data)

    def keys(self, prefix: str) -> list[str]:
        return sorted(k for k in self._m if k.startswith(prefix))


class FileStore:
    """LocalStore backed by a directory (used by the CLI so the local copy survives between runs)."""

    def __init__(self, root: Path):
        self._root = root

    def move(self, root: Path) -> None:
        """Renames the directory (the list id is only known once the list is created)."""
        root.parent.mkdir(parents=True, exist_ok=True)
        if self._root.exists():
            self._root.rename(root)
        self._root = root

    def _path(self, key: str) -> Path:
        p = (self._root / key).resolve()
        if self._root.resolve() not in p.parents:
            raise StorageAccessError(f"path outside the folder: {key}")
        return p

    def get(self, key: str) -> bytes | None:
        p = self._path(key)
        return p.read_bytes() if p.is_file() else None

    def put(self, key: str, data: bytes) -> None:
        p = self._path(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, p)

    def keys(self, prefix: str) -> list[str]:
        if not self._root.is_dir():
            return []
        out = [p.relative_to(self._root).as_posix() for p in self._root.rglob("*") if p.is_file()]
        return sorted(k for k in out if k.startswith(prefix) and not k.endswith(".tmp"))
