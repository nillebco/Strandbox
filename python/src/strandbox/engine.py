"""Format v2/v3 sync engine (FORMAT.md § 7–10). Mirrors packages/core/src/engine.ts.

Generic over the Y.Doc: it never looks inside the application roots.
"""

import contextlib
import json
import re
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import pycrdt

from .encoding import from_b64, utf8
from .ids import new_list_id, new_ntfy_topic
from .jcs import canonicalize
from .keys import (
    DeviceKey,
    MemberIdentity,
    UnknownWrapperError,
    generate_list_key,
    genesis_epoch_id,
    key_id,
    merge_epoch_id,
    rotate_epoch_id,
    unwrap_epoch_key,
    wrap_epoch_key,
)
from .keys import fingerprint as member_fingerprint
from .log import (
    Heads,
    ValidLine,
    build_checkpoint_line,
    build_op_line,
    decrypt_op_line,
    genesis_prev,
    hash_line,
    initial_cursor,
    is_b64,
    parse_canonical,
    validate_log_file,
)
from .members import (
    assert_app_supported,
    build_manifest,
    build_member_doc,
    decrypt_list_name,
    device_entry,
    digest_account,
    parse_manifest,
    validate_member_doc,
    verify_manifest,
)
from .membership import (
    EntryMeta,
    EpochNode,
    MembershipState,
    build_membership_entry,
    compute_membership,
    invite_digest,
    validate_membership_file,
)
from .primitives import sha256
from .storage import (
    FileMeta,
    FolderRef,
    LocalStore,
    MemoryStore,
    StorageAdapter,
    StorageConflictError,
    StorageExistsError,
    StorageNotFoundError,
)
from .v3 import archive_id, email_digest, open_archive, seal_archive
from .ydoc import AppSpec, apply_updates, capture_update, doc_state, doc_state_json, new_doc, set_settings

DEFAULT_NTFY = "https://ntfy.sh"
CHECKPOINT_EVERY = 16
RE_MEMBER = re.compile(r"^members/([a-z2-7]+)\.json$")
RE_FILE = re.compile(r"^(log|membership)/(d_[a-z2-7]+)\.jsonl$")
RE_KEY = re.compile(r"^keys/(e_[a-z2-7]{32})/(k_[a-z2-7]{16})/([a-z2-7]+)\.age$")
RE_ARCHIVE = re.compile(r"^archive/(e_[a-z2-7]{32})/(k_[a-z2-7]{16})/(a_[a-z2-7]{26})\.json$")
RE_DEVICE = re.compile(r"^d_[a-z2-7]+$")
# Issue reason of an archive that fails validation (identical in TypeScript and Python).
INVALID_ARCHIVE = "invalid archive"
# Local store keys (client-private, not part of the format; the same as packages/core/src/engine.ts, proposal 0004):
# `cache/list.json` (write-once, verified at every sync) and `fc/<path>` ("<rev>\n" + the storage content of member
# documents, log and membership files, archives and key files addressed to this member: signed or encrypted bytes,
# never decrypted content).
K_MANIFEST = "cache/list.json"


def iso_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _enc(o: Any) -> bytes:
    return utf8(canonicalize(o) + "\n")


def _lines(data: bytes) -> list[bytes]:
    """Complete lines (without "\n")."""
    return data.split(b"\n")[:-1]


def _parsed(raw: bytes) -> Any:
    try:
        return json.loads(raw)
    except ValueError:
        return None


def _has_v2_line(data: bytes) -> bool:
    """Does a membership file hold an entry of version 2 (which may carry an email in clear)?"""
    return any(
        isinstance(o, dict) and o.get("v") == 2 and not isinstance(o.get("v"), bool) for o in map(_parsed, _lines(data))
    )


def _completed(data: bytes) -> bytes:
    """Completed lines only (up to the last "\n")."""
    return data[: data.rfind(b"\n") + 1]


@dataclass
class _Archive:
    members: dict[str, dict[str, Any]]
    membership: dict[str, bytes]


@dataclass
class Me:
    identity: MemberIdentity
    device: DeviceKey
    extra_accounts: list[dict[str, str]] = field(default_factory=list)


@dataclass
class Issue:
    path: str
    reason: str
    line: int | None = None

    def as_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {"path": self.path, "reason": self.reason}
        if self.line is not None:
            d["line"] = self.line
        return d


@dataclass
class PendingMember:
    member_id: str
    admissible: bool
    reason: str
    # best known email for display (declared in clear by a version 1 document, or found through the access list or
    # the attested writer); empty if unknown; not verified on a storage without attestation
    email: str = ""


@dataclass
class SyncReport:
    epoch: str | None
    heads: list[str]
    owner: str
    active: list[str]
    issues: list[Issue]
    pending: list[PendingMember]
    access_without_key: list[dict[str, str]] | None  # None: access list unavailable for this storage
    repaired: list[str]
    format: int = 2  # 3 when the list is in v3 mode (no email in clear, FORMAT.md § 5)


@dataclass
class _View:
    path: str
    kind: str
    device: str
    data: bytes
    lines: list[ValidLine]


class ListEngine:
    def __init__(
        self,
        adapter: StorageAdapter,
        folder: FolderRef,
        me: Me,
        app: AppSpec,
        now: Callable[[], str] = iso_now,
        store: LocalStore | None = None,
        auto_upgrade: bool = False,
        concurrency: int = 6,
    ):
        self.adapter = adapter
        self.concurrency = max(1, concurrency)  # downloads in flight during a sync (as in TypeScript)
        self.auto_upgrade = auto_upgrade  # the owner's client upgrades a v2 list at its sync (FORMAT.md § 8.7)
        self.folder = folder
        self.me = me
        self.app = app
        self.now = now
        self.store: LocalStore = store if store is not None else MemoryStore()
        self.doc: pycrdt.Doc = new_doc(app)
        self.manifest: dict[str, Any] = {}
        self.ms: MembershipState
        self._members: dict[str, tuple[dict[str, Any], FileMeta]] = {}
        self._bad_members: dict[str, tuple[str, str]] = {}
        self._listing: list[FileMeta] = []
        self._paths: set[str] = set()
        self._remote: dict[str, tuple[str, bytes]] = {}
        # last known storage content of the files the engine reads, by path: (rev, bytes); persisted under fc/
        self._files: dict[str, tuple[str, bytes]] = {}
        self._conflicts: list[str] = []
        self._need_manifest = False
        self._eff: dict[str, bytes] = {}
        self._views: dict[str, _View] = {}
        self._keys: dict[str, dict[str, bytes]] = {}
        self._bad_key_files: set[str] = set()
        self._applied: dict[str, bytes] = {}
        self._fetch_issues: list[Issue] = []
        self._issues: list[Issue] = []
        self._repaired: list[str] = []
        self._access_warnings: list[dict[str, str]] | None = [] if adapter.capabilities.access_list else None
        # every valid key envelope addressed to this member, by path, before the state is known (FORMAT.md § 8.7)
        self._tentative: dict[str, tuple[str, str, bytes, str]] = {}
        self._archives: dict[str, _Archive] = {}
        self._bad_archives: set[str] = set()
        self._prefixes: dict[str, bytes] = {}
        self._prefix_issues: dict[str, Issue] = {}
        self._unreadable_archives = False
        self._access_all: list[dict[str, str]] | None = None
        self._my_account: dict[str, str] | None = None
        self.ms = MembershipState("", {}, [], None, [], "", set(), set(), set(), [], [], [])

    # ------------------------------------------------------------ properties
    @property
    def list_id(self) -> str:
        return self.manifest["list_id"]

    @property
    def epoch(self) -> str | None:
        """Current epoch id, or None while several heads await a merge."""
        return self.ms.current

    @property
    def _my_id(self) -> str:
        return self.me.identity.member_id

    def _own_path(self, kind: str) -> str:
        return f"{kind}/{self.me.device.device_id}.jsonl"

    def _node(self, epoch: str | None) -> EpochNode | None:
        return self.ms.nodes.get(epoch) if epoch else None

    @property
    def v3(self) -> bool:
        """v3 mode (FORMAT.md § 5): no email in clear is written."""
        return self.manifest.get("v") == 3 or self.ms.upgraded or any(RE_ARCHIVE.match(p) for p in self._paths)

    @property
    def _entry_versions(self) -> tuple[int, ...]:
        return (3,) if self.manifest.get("v") == 3 else (2, 3)

    def _archived_docs(self, member_id: str) -> list[dict[str, Any]]:
        return [
            self._archives[p].members[member_id]
            for p in sorted(self._archives)
            if member_id in self._archives[p].members
        ]

    def _identity(self, member_id: str) -> dict[str, Any] | None:
        """A member's identity: its folder document, else an archived one; devices of all its documents (§ 8.7)."""
        folder = self._members.get(member_id)
        docs = ([folder[0]] if folder else []) + self._archived_docs(member_id)
        if not docs:
            return None
        devices: dict[str, dict[str, str]] = {}
        for d in docs:
            for dv in d["devices"]:
                devices.setdefault(dv["device_id"], dv)
        first = docs[0]
        return {
            "ed25519_pub": from_b64(first["ed25519_pub"]),
            "age_recipient": first["age_recipient"],
            "devices": list(devices.values()),
            "accounts": first["accounts"],
        }

    def _known_ids(self) -> list[str]:
        ids = set(self._members)
        for a in self._archives.values():
            ids |= set(a.members)
        return sorted(ids)

    def _write_key(self, epoch: str) -> bytes | None:
        """Lowest key id of an epoch among the keys held (FORMAT.md § 7)."""
        ks = self._keys.get(epoch) or {}
        return ks[min(ks)] if ks else None

    # ------------------------------------------------------------ create / open
    @classmethod
    def create(
        cls,
        adapter: StorageAdapter,
        me: Me,
        app: AppSpec,
        name: str,
        now: Callable[[], str] = iso_now,
        store: LocalStore | None = None,
        auto_upgrade: bool = False,
        create_version: int = 3,
    ) -> "ListEngine":
        """`create_version` 2 makes the lists v2 clients made, for upgrade tests only."""
        list_id = new_list_id()
        folder = adapter.create_folder(name, list_id=list_id)
        e = cls(adapter, folder, me, app, now, store, auto_upgrade)
        genesis = genesis_epoch_id(list_id)
        key = generate_list_key()
        e.manifest = build_manifest(me.identity, list_id, now(), name, key, app.id, app.schema, v=create_version)
        manifest_bytes = _enc(e.manifest)
        adapter.write(folder, "list.json", manifest_bytes, create_only=True)
        e.store.put(K_MANIFEST, manifest_bytes)
        e._write_own_member_doc()
        wrapped = wrap_epoch_key(me.identity, me.identity.member_id, me.identity.age_recipient, list_id, genesis, key)
        key_path = f"keys/{genesis}/{key_id(key)}/{me.identity.member_id}.age"
        w = adapter.write(folder, key_path, wrapped, create_only=True)
        e._cache_file(key_path, w.rev, wrapped)
        e._keys[genesis] = {key_id(key): key}
        e.sync()
        settings = {"name": name, "ntfy_server": DEFAULT_NTFY, "ntfy_topic": new_ntfy_topic(), "epoch": genesis}
        e.transact(lambda d: set_settings(d, settings))
        return e

    @classmethod
    def open(
        cls,
        adapter: StorageAdapter,
        folder: FolderRef,
        me: Me,
        app: AppSpec,
        now: Callable[[], str] = iso_now,
        store: LocalStore | None = None,
        auto_upgrade: bool = False,
    ) -> "ListEngine":
        """Opens a v2 or v3 list. Refuses (UnsupportedAppError), before any write, if the app or schema differs.

        Files already in the local store with an unchanged rev are not downloaded again; `list.json` is downloaded
        once, with the other files of the first sync. An invitee writes its member document, then applies the listing
        it already has (no second listing of the folder)."""
        e = cls(adapter, folder, me, app, now, store, auto_upgrade)
        e._load_file_cache()
        cached = e.store.get(K_MANIFEST)  # list.json is write-once and verified at every sync
        if cached is not None:
            e.manifest = parse_manifest(json.loads(cached))
            assert_app_supported(e.manifest, app.id, app.schema)
        else:
            e._need_manifest = True  # read by the first download, checked before anything is written
        e.sync()
        if not e._has_own_device():
            e._write_own_member_doc()
            e._fetch(e._listing)
            e._recompute()
            if e._migrate():
                e.sync()
        return e

    def _has_own_device(self) -> bool:
        mine = self._members.get(self._my_id)
        return mine is not None and any(d["device_id"] == self.me.device.device_id for d in mine[0]["devices"])

    # ------------------------------------------------------------ local file cache (as in TypeScript)
    def _load_file_cache(self) -> None:
        for k in self.store.keys("fc/"):
            b = self.store.get(k)
            nl = b.find(b"\n") if b is not None else -1
            if b is not None and nl > 0:
                self._files[k[3:]] = (b[:nl].decode(), b[nl + 1 :])

    def _cache_file(self, path: str, rev: str, data: bytes) -> None:
        if self._files.get(path) == (rev, data):
            return
        self._files[path] = (rev, data)
        self.store.put(f"fc/{path}", utf8(f"{rev}\n") + data)

    def _wanted(self, path: str) -> bool:
        """Files the engine downloads: member documents, log and membership files, archives, own key files."""
        k = RE_KEY.match(path)
        mine = k is not None and k.group(3) == self._my_id
        return bool(mine or RE_MEMBER.match(path) or RE_FILE.match(path) or RE_ARCHIVE.match(path))

    def _read_cached(self, meta: FileMeta) -> bytes:
        c = self._files.get(meta.path)
        if c is not None and c[0] == meta.rev:
            return c[1]
        data = self.adapter.read(self.folder, meta.path)
        self._cache_file(meta.path, meta.rev, data)
        return data

    def _try_read(self, path: str) -> bytes | None:
        try:
            return self.adapter.read(self.folder, path)
        except Exception:  # noqa: BLE001
            return None

    def _download(self) -> list[FileMeta]:
        """Network part of a sync: the listing, then every wanted file whose rev changed, `concurrency` at a time."""
        listing = self.adapter.list(self.folder, "")
        self._conflicts = sorted(getattr(self.adapter, "conflict_copies", lambda _f: [])(self.folder))
        jobs: list[Callable[[], Any]] = []
        for m in listing:
            c = self._files.get(m.path)
            if self._wanted(m.path) and (c is None or c[0] != m.rev):
                jobs.append(lambda m=m: (m, self._try_read(m.path)))
        manifest_meta = next((m for m in listing if m.path == "list.json"), None)
        if self._need_manifest:
            if manifest_meta is None:
                raise StorageNotFoundError("list.json")
            jobs.append(lambda: (manifest_meta, self.adapter.read(self.folder, "list.json")))
        if f"members/{self._my_id}.json" not in {m.path for m in listing}:
            jobs.append(lambda: (None, self.adapter.account()))  # needed to write the member document: warm it up
        if len(jobs) <= 1 or self.concurrency == 1:
            results = [j() for j in jobs]
        else:
            with ThreadPoolExecutor(max_workers=min(self.concurrency, len(jobs))) as pool:
                results = list(pool.map(lambda j: j(), jobs))
        for meta, data in results:
            if meta is None or data is None:
                continue  # a failed download is read again, and fails, where the file is used
            if meta.path == "list.json":
                manifest = parse_manifest(json.loads(data))
                assert_app_supported(manifest, self.app.id, self.app.schema)
                self.manifest = manifest
                self.store.put(K_MANIFEST, data)
                self._need_manifest = False
            else:
                self._cache_file(meta.path, meta.rev, data)
        return listing

    def _write_own_member_doc(self) -> FileMeta:
        """In v3 mode the document is of version 2 (digests); a version 1 document is removed first and created
        again, never overwritten in place (the provider's revision history would keep the email, FORMAT.md § 6)."""
        acct = self.adapter.account()
        self._my_account = acct
        existing = self._members.get(self._my_id)
        v3 = self.v3
        accounts = [{"provider": self.adapter.provider, "account_id": acct["accountId"], "email": acct["email"]}] + [
            a for a in self.me.extra_accounts if a["provider"] != self.adapter.provider
        ]
        if v3:
            accounts = [digest_account(self.list_id, a) for a in accounts]
        ident = self._identity(self._my_id)
        devices = list(ident["devices"]) if ident else []
        if not any(d["device_id"] == self.me.device.device_id for d in devices):
            devices.append(device_entry(self.me.device, self.now()))
        doc = build_member_doc(self.me.identity, accounts, devices, 2 if v3 else 1)
        path = f"members/{self._my_id}.json"
        if existing and v3 and existing[0]["v"] == 1:
            self.adapter.remove(self.folder, path, existing[1].rev)
            existing = None
        data = _enc(doc)
        if existing:
            w = self.adapter.write(self.folder, path, data, existing[1].rev)
        else:
            w = self.adapter.write(self.folder, path, data, create_only=True)
        self._wrote(w, data)
        return w

    def _wrote(self, w: FileMeta, data: bytes) -> None:
        """Records a file this client just wrote: file cache, known paths, and the listing applied without a new one."""
        if self._wanted(w.path):
            self._cache_file(w.path, w.rev, data)
        self._paths.add(w.path)
        self._listing = sorted([m for m in self._listing if m.path != w.path] + [w], key=lambda m: m.path)

    # ------------------------------------------------------------ sync
    def sync(self) -> SyncReport:
        """Reads the folder, reconciles it with the local copy (repairing own files) and recomputes everything."""
        # v3 housekeeping (own member document, upgrade, cleanup) changes the folder: read it again after it
        for _ in range(3):
            self._fetch()
            self._recompute()
            if not self._migrate():
                break
        return self.report()

    def _fetch(self, listing: list[FileMeta] | None = None) -> None:
        """Downloads (unless `listing` is given: the listing already known, files from the cache) and reconciles."""
        self._listing = self._download() if listing is None else listing
        self._paths = {m.path for m in self._listing}
        self._load_members()
        self._read_archives()
        creator = self._identity(self.manifest["creator"])
        # FORMAT.md § 8.7: a client that cannot read the archives may not see the creator's document yet
        if creator is None and not self._unreadable_archives:
            raise ValueError("list.json: creator's member document not found")
        if creator is not None and not verify_manifest(self.manifest, creator["ed25519_pub"]):
            raise ValueError("list.json: invalid signature")

        by_path = {m.path: m for m in self._listing}
        local = [k[4:] for k in self.store.keys("raw/")]
        self._fetch_issues = []
        self._repaired = []
        # § 10.4: conflict copies left by a sync client are reported and otherwise ignored
        for path in self._conflicts:
            self._fetch_issues.append(Issue(path, "conflict copy"))
        archived = {f"membership/{d}.jsonl" for d in self._prefixes}
        for path in sorted({p for p in by_path if RE_FILE.match(p)} | set(local) | archived):
            meta = by_path.get(path)
            r: bytes | None = None
            if meta is not None:
                r = self._read_cached(meta)
                self._remote[path] = (meta.rev, r)
            else:
                self._remote.pop(path, None)
            r = self._logical(path, r)
            loc = self.store.get(f"raw/{path}") or b""
            reason: str | None = None
            if r is None:
                reason = "file missing" if loc else None
            elif not r.startswith(loc):
                reason = "file truncated" if loc.startswith(r) else "chain diverged"
            if reason is None:
                self._eff[path] = r or b""
                continue
            self._fetch_issues.append(Issue(path, reason))
            self._eff[path] = loc
            if RE_FILE.match(path).group(2) == self.me.device.device_id:  # type: ignore[union-attr]
                # § 10.3: the owner rewrites its own file from its local copy.
                up = self._to_folder(path, loc)
                if meta is not None:
                    w = self.adapter.write(self.folder, path, up, meta.rev)
                else:
                    w = self.adapter.write(self.folder, path, up, create_only=True)
                self._remote[path] = (w.rev, up)
                self._wrote(w, up)
                self._repaired.append(path)
        self._fetch_issues.extend(self._prefix_issues.values())

    def _load_members(self) -> None:
        seen: set[str] = set()
        for meta in self._listing:
            m = RE_MEMBER.match(meta.path)
            if not m:
                continue
            mid = m.group(1)
            seen.add(meta.path)
            cached = self._members.get(mid)
            bad = self._bad_members.get(meta.path)
            if (cached and cached[1].rev == meta.rev) or (bad and bad[0] == meta.rev):
                continue
            try:
                doc = validate_member_doc(json.loads(self._read_cached(meta)), mid)
                self._members[mid] = (doc, meta)
                self._bad_members.pop(meta.path, None)
            except Exception as e:  # noqa: BLE001
                self._members.pop(mid, None)
                self._bad_members[meta.path] = (meta.rev, str(e))
        for mid in list(self._members):
            if f"members/{mid}.json" not in seen:
                del self._members[mid]
        for path in list(self._bad_members):
            if path not in seen:
                del self._bad_members[path]

    # ------------------------------------------------------------ archives (FORMAT.md § 8.7)
    def _read_archives(self) -> None:
        """Tentative keys and archives, until no new identity or key appears; then the archived prefixes."""
        key_paths = sorted(p for p in self._paths if (m := RE_KEY.match(p)) and m.group(3) == self._my_id)
        arch_paths = sorted(p for p in self._paths if RE_ARCHIVE.match(p))
        by_path = {m.path: m for m in self._listing}

        def read(path: str) -> bytes:
            meta = by_path.get(path)
            return self._read_cached(meta) if meta is not None else self.adapter.read(self.folder, path)

        for p in list(self._archives):
            if p not in self._paths:
                del self._archives[p]

        def pub_of(mid: str) -> bytes | None:
            ident = self._identity(mid)
            return ident["ed25519_pub"] if ident else None

        changed = True
        while changed:
            changed = False
            for path in key_paths:
                if path in self._tentative or path in self._bad_key_files:
                    continue
                m = RE_KEY.match(path)
                epoch, kid = m.group(1), m.group(2)  # type: ignore[union-attr]
                try:
                    data = read(path)
                    key, by = unwrap_epoch_key(self.me.identity, data, self.list_id, epoch, kid, pub_of)
                except UnknownWrapperError:
                    continue
                except Exception:  # noqa: BLE001 - never any detail about the secret
                    self._bad_key_files.add(path)
                    continue
                self._tentative[path] = (epoch, kid, key, by)
                changed = True
            for path in arch_paths:
                if path in self._archives or path in self._bad_archives:
                    continue
                m = RE_ARCHIVE.match(path)
                epoch, kid, aid = m.group(1), m.group(2), m.group(3)  # type: ignore[union-attr]
                key = next((t[2] for t in self._tentative.values() if t[0] == epoch and t[1] == kid), None)
                if key is None:
                    continue
                try:
                    self._archives[path] = self._parse_archive(read(path), epoch, kid, aid, key)
                    changed = True
                except Exception:  # noqa: BLE001
                    self._bad_archives.add(path)
        self._unreadable_archives = any(p not in self._archives and p not in self._bad_archives for p in arch_paths)
        self._prefixes = {}
        self._prefix_issues = {}
        cands: dict[str, list[bytes]] = {}
        for p in sorted(self._archives):
            for d, b in self._archives[p].membership.items():
                cands.setdefault(d, []).append(b)
        for d, bs in cands.items():
            ordered = sorted(bs, key=lambda b: (-len(b), b))
            longest = ordered[0]
            if any(not longest.startswith(b) for b in ordered):
                path = f"membership/{d}.jsonl"
                self._prefix_issues[path] = Issue(path, "chain diverged")
            self._prefixes[d] = longest

    def _parse_archive(self, data: bytes, epoch: str, kid: str, aid: str, key: bytes) -> _Archive:
        if archive_id(data) != aid:
            raise ValueError(INVALID_ARCHIVE)
        env = parse_canonical(data.decode())
        if set(env) != {"ct", "epoch", "kid", "list_id", "nonce", "v"} or env["v"] != 3:
            raise ValueError(INVALID_ARCHIVE)
        if (
            env["epoch"] != epoch
            or env["kid"] != kid
            or env["list_id"] != self.list_id
            or not is_b64(env["nonce"], 24)
            or not is_b64(env["ct"])
        ):
            raise ValueError(INVALID_ARCHIVE)
        plain = parse_canonical(open_archive(key, env).decode())
        if set(plain) != {"members", "membership", "v"} or plain["v"] != 3:
            raise ValueError(INVALID_ARCHIVE)
        if not isinstance(plain["members"], dict) or not isinstance(plain["membership"], dict):
            raise ValueError(INVALID_ARCHIVE)
        out = _Archive({}, {})
        for mid, text in plain["members"].items():
            if not isinstance(text, str):
                raise ValueError(INVALID_ARCHIVE)
            out.members[mid] = validate_member_doc(json.loads(text), mid)
        for d, text in plain["membership"].items():
            if not isinstance(text, str) or not RE_DEVICE.match(d) or not text.endswith("\n"):
                raise ValueError(INVALID_ARCHIVE)
            out.membership[d] = utf8(text)
        return out

    def _logical(self, path: str, folder: bytes | None) -> bytes | None:
        """Effective remote content of a log or membership file: archived prefix ‖ folder content (§ 8.7)."""
        m = RE_FILE.match(path)
        a = self._prefixes.get(m.group(2)) if m and m.group(1) == "membership" else None
        if not a:
            return folder
        if folder is None or a.startswith(folder):
            return a
        if folder.startswith(a):
            return folder
        first = _parsed(_lines(folder)[0]) if _lines(folder) else None
        prev = first.get("prev") if isinstance(first, dict) else None
        last = _lines(a)[-1] if _lines(a) else None
        if prev is not None and last is not None and prev == sha256(last).hex():
            return a + folder
        self._prefix_issues[path] = Issue(path, "chain diverged")
        return a

    def _to_folder(self, path: str, loc: bytes) -> bytes:
        """Bytes to upload for an own file: the local copy minus the archived prefix."""
        m = RE_FILE.match(path)
        a = self._prefixes.get(m.group(2)) if m and m.group(1) == "membership" else None
        return loc[len(a) :] if a and loc.startswith(a) else loc

    # ------------------------------------------------------------ v3 housekeeping (FORMAT.md § 6, § 8.7)
    def _migrate(self) -> bool:
        """After a sync: the owner upgrades a v2 list (with `auto_upgrade`); in v3 mode, every member replaces a
        version 1 member document, and the owner archives and removes plaintext-bearing files. True if it wrote."""
        me = self._my_id
        member = me in self.ms.members
        cur = self._node(self.ms.current)
        key = self._write_key(cur.id) if cur else None
        wrote = False
        if (
            self.auto_upgrade
            and member
            and cur is not None
            and key is not None
            and self.ms.owner == me
            and self.manifest["v"] == 2
            and not self.ms.upgraded
        ):
            self._append_membership(cur.id, {"op": "upgrade", "gen": self._gen})
            wrote = True
        if not self.v3:
            return wrote
        own = self._members.get(me)
        if (own is not None and own[0]["v"] == 1) or (own is None and self._identity(me) is not None):
            self._write_own_member_doc()
            wrote = True
        if member and cur is not None and key is not None and self.ms.owner == me and self._cleanup(cur.id, key):
            wrote = True
        return wrote

    def _cleanup(self, epoch: str, key: bytes) -> bool:
        """Archives the plaintext-bearing files under a key of the current epoch, then removes them (§ 8.7)."""
        docs: list[tuple[str, str, str]] = []  # (member id or device id, rev, text)
        for mid in sorted(self._members):
            doc, meta = self._members[mid]
            text = self.adapter.read(self.folder, meta.path).decode() if doc["v"] == 1 else ""
            if text and (_parsed(text.encode()) or {}).get("v") == 1:  # not replaced since the listing
                docs.append((mid, meta.rev, text))
        logs: list[tuple[str, str, str]] = []
        for path in sorted(self._remote):
            m = RE_FILE.match(path)
            rev, data = self._remote[path]
            if m and m.group(1) == "membership" and _has_v2_line(data):
                logs.append((m.group(2), rev, _completed(self._logical(path, data) or b"").decode()))
        if not docs and not logs:
            return False
        plain = utf8(
            canonicalize({"members": {d[0]: d[2] for d in docs}, "membership": {lg[0]: lg[2] for lg in logs}, "v": 3})
        )
        kid = key_id(key)
        data = utf8(canonicalize(seal_archive(key, list_id=self.list_id, epoch=epoch, kid=kid, plain=plain)))
        with contextlib.suppress(StorageExistsError):
            self.adapter.write(self.folder, f"archive/{epoch}/{kid}/{archive_id(data)}.json", data, create_only=True)
        paths = [(f"members/{d[0]}.json", d[1]) for d in docs] + [(f"membership/{lg[0]}.jsonl", lg[1]) for lg in logs]
        for path, rev in paths:
            # changed since it was read: the next sync archives it
            with contextlib.suppress(StorageConflictError):
                self.adapter.remove(self.folder, path, rev)
        return True

    def upgrade(self) -> bool:
        """Owner only: puts a list created in v2 in v3 mode now (§ 8.7), then syncs (which runs the cleanup).

        Returns False if the list already is in v3 mode. `auto_upgrade` does the same at the owner's sync.
        """
        cur = self._require_owner()
        if self.manifest["v"] == 3 or self.ms.upgraded:
            return False
        self._append_membership(cur.id, {"op": "upgrade", "gen": self._gen})
        self.sync()
        return True

    def _device_owner(self, device_id: str) -> tuple[str, bytes] | None:
        for mid in self._known_ids():
            ident = self._identity(mid)
            for d in ident["devices"] if ident else []:
                if d["device_id"] == device_id:
                    return mid, from_b64(d["ed25519_pub"])
        return None

    def _keep_local(self, path: str, valid: bytes) -> None:
        if len(valid) > len(self.store.get(f"raw/{path}") or b""):
            self.store.put(f"raw/{path}", valid)

    def _recompute(self) -> None:
        """Recomputes membership, keys, accepted lines and the document from the effective file contents."""
        issues: list[Issue] = [Issue(p, b[1]) for p, b in self._bad_members.items()] + list(self._fetch_issues)
        issues += [Issue(p, INVALID_ARCHIVE) for p in sorted(self._bad_archives) if p in self._paths]
        views: dict[str, _View] = {}

        def resolve(by: str) -> tuple[bytes, set[str]] | None:
            ident = self._identity(by)
            if ident is None:
                return None
            return ident["ed25519_pub"], {d["device_id"] for d in ident["devices"]}

        paths = sorted(self._eff)
        metas: list[EntryMeta] = []
        line_of: dict[int, int] = {}
        for path in paths:
            kind, device = RE_FILE.match(path).groups()  # type: ignore[union-attr]
            if kind != "membership":
                continue
            data = self._eff[path]
            start = initial_cursor("membership", self.list_id, device)
            if self._unreadable_archives and data:
                # FORMAT.md § 8.7: a file continuing an archive this client cannot read waits, silently
                first = _parsed(_lines(data)[0]) if _lines(data) else None
                if not isinstance(first, dict) or first.get("prev") != start.prev:
                    continue
            r = validate_membership_file(data, start, device, resolve, self._entry_versions)
            if r.issue:
                issues.append(Issue(path, r.issue[1], r.issue[0]))
            valid = data[: r.cursor.offset]
            self._keep_local(path, valid)
            views[path] = _View(path, kind, device, valid, r.valid)
            for v in r.valid:
                meta = EntryMeta(v.line, device, v.hash)
                metas.append(meta)
                line_of[id(meta)] = v.index
        self.ms = compute_membership(self.list_id, self.manifest["creator"], metas)
        for meta, reason in self.ms.rejected:
            issues.append(Issue(f"membership/{meta.device}.jsonl", reason, line_of[id(meta)]))
        self._load_keys()

        accepted: list[tuple[str, bytes]] = []
        checkpoints: list[dict[str, Any]] = []
        for path in paths:
            kind, device = RE_FILE.match(path).groups()  # type: ignore[union-attr]
            if kind != "log":
                continue
            owner = self._device_owner(device)
            if owner is None:
                continue  # unknown device: waits for its member document
            data = self._eff[path]
            r = validate_log_file(data, initial_cursor("log", self.list_id, device), owner[1])
            if r.issue:
                issues.append(Issue(path, r.issue[1], r.issue[0]))
            valid = data[: r.cursor.offset]
            self._keep_local(path, valid)
            views[path] = _View(path, kind, device, valid, r.valid)

            # § 9.3 acceptance
            if owner[0] not in self.ms.admitted:
                continue  # waits for its admission
            cuts = [x["cutoff"][owner[0]] for x in self.ms.rotations if owner[0] in x["cutoff"]]
            cut = max(c.get(device, [0])[0] for c in cuts) if cuts else None
            for v in r.valid:
                line = v.line
                if cut is not None and line["seq"] > cut:
                    issues.append(Issue(path, "beyond rotation cutoff", v.index))
                    break
                if line["t"] == "cp":
                    checkpoints.append(line)
                    continue
                node = self.ms.nodes.get(line["epoch"])
                if node is None or owner[0] in node.excluded:
                    break  # waits
                key = self._keys.get(line["epoch"], {}).get(line["kid"])
                if key is None:
                    break  # waits for the key
                try:
                    accepted.append(
                        (f"{path}#{line['seq']}#{v.hash}", decrypt_op_line(line, key, self.list_id, device))
                    )
                except Exception:  # noqa: BLE001
                    issues.append(Issue(path, "decryption failed", v.index))
                    break
        self._views = views

        # The accepted set can shrink (a rotation cutoff read later): rebuild the document then.
        ids = {a[0] for a in accepted}
        if any(i not in ids for i in self._applied):
            self.doc = new_doc(self.app)
            self._applied = {}
        fresh = [a for a in accepted if a[0] not in self._applied]
        if fresh:
            for i, payload in fresh:
                try:
                    self.doc.apply_update(payload)
                    self._applied[i] = payload
                except Exception:  # noqa: BLE001
                    path, seq, _ = i.split("#")
                    issues.append(Issue(path, "invalid Yjs update", int(seq)))
            # pycrdt workaround for out-of-order delivery, see ydoc.apply_updates
            apply_updates(self.doc, list(self._applied.values()), self.app)

        # § 10.2: heads attested by checkpoints prove truncation and divergence.
        for cp in checkpoints:
            for kind in ("log", "membership"):
                for device, (seq, h) in sorted(cp["heads"][kind].items()):
                    path = f"{kind}/{device}.jsonl"
                    vw = views.get(path)
                    if seq == 0 or (vw is None and kind == "log" and self._device_owner(device) is None):
                        continue
                    last = vw.lines[-1].line["seq"] if vw and vw.lines else 0
                    at = next((x for x in vw.lines if x.line["seq"] == seq), None) if vw else None
                    if last < seq:
                        issues.append(Issue(path, "file truncated"))
                    elif at is None or at.hash != h:
                        issues.append(Issue(path, "chain diverged"))

        uniq: dict[tuple[str, int, str], Issue] = {}
        for i in issues:
            uniq.setdefault((i.path, i.line or 0, i.reason), i)
        self._issues = [uniq[k] for k in sorted(uniq)]

    def _load_keys(self) -> None:
        """Keeps the tentative keys whose wrapper is admitted and not excluded from the epoch (FORMAT.md § 7)."""
        for path in sorted(self._tentative):
            epoch, kid, key, by = self._tentative[path]
            node = self.ms.nodes.get(epoch)
            if node is None or path not in self._paths or kid in self._keys.get(epoch, {}):
                continue
            if by not in self.ms.admitted or by in node.excluded:
                continue  # the wrapper may be admitted by entries not read yet
            self._keys.setdefault(epoch, {})[kid] = key

    def email_of(self, member_id: str) -> str:
        """Best known email of a member, for display only (FORMAT.md § 6): declared in clear by a version 1
        document, this client's own account, the access list (last check_access()) by account id, or the attested
        writer of its document when the digest matches. Empty if unknown."""
        ident = self._identity(member_id)
        acct = next((a for a in ident["accounts"] if a["provider"] == self.adapter.provider), None) if ident else None
        if acct is None:
            return ""
        if "email" in acct:
            return acct["email"]
        if member_id == self._my_id and self._my_account:
            return self._my_account["email"]
        hit = next((a.get("email") for a in self._access_all or [] if a["accountId"] == acct["account_id"]), None)
        if hit:
            return hit
        m = self._members.get(member_id)
        mb = m[1].modified_by if m else None
        if (
            mb
            and mb.get("accountId") == acct["account_id"]
            and mb.get("email")
            and email_digest(self.list_id, mb["email"]) == acct["email_h"]
        ):
            return mb["email"]
        return ""

    _declared_email = email_of

    def report(self) -> SyncReport:
        pending = []
        for mid in sorted(self._members):
            if mid not in self.ms.members and mid not in self.ms.gone:
                why = self._admissibility(mid)
                pending.append(PendingMember(mid, why is None, why or "ok", self.email_of(mid)))
        return SyncReport(
            epoch=self.ms.current,
            heads=list(self.ms.heads),
            owner=self.ms.owner,
            active=sorted(self.ms.members),
            issues=list(self._issues),
            pending=pending,
            access_without_key=self._access_warnings,
            repaired=list(self._repaired),
            format=3 if self.v3 else 2,
        )

    def check_access(self) -> list[dict[str, str]] | None:
        """Accounts with access that are not members, or None when the storage has no access list."""
        if not self.adapter.capabilities.access_list:
            self._access_warnings = None
            return None
        known = set()
        for mid in self.ms.members:
            ident = self._identity(mid)
            known |= (
                {a["account_id"] for a in ident["accounts"] if a["provider"] == self.adapter.provider}
                if ident
                else set()
            )
        access = self.adapter.list_access(self.folder)
        self._access_all = access
        if self._my_account is None:
            self._my_account = self.adapter.account()
        self._access_warnings = [a for a in access if a["accountId"] not in known]
        return self._access_warnings

    # ------------------------------------------------------------ own files
    def _heads_of(self, kind: str) -> Heads:
        h: Heads = {}
        for path in sorted(self._views):
            v = self._views[path]
            if v.kind == kind and v.lines:
                h[v.device] = [v.lines[-1].line["seq"], v.lines[-1].hash]
        return h

    def _append(self, kind: str, build: Callable[[int, str], list[str]]) -> list[str]:
        """Appends lines built from the current head of an own file, then recomputes. Returns the raw lines."""
        path = self._own_path(kind)
        v = self._views.get(path)
        last = v.lines[-1] if v and v.lines else None
        seq = (last.line["seq"] if last else 0) + 1
        prev = last.hash if last else genesis_prev(kind, self.list_id, self.me.device.device_id)
        raws = build(seq, prev)
        data = (v.data if v else b"") + utf8("".join(r + "\n" for r in raws))
        remote = self._remote.get(path)
        up = self._to_folder(path, data)  # a file with an archived prefix holds only what follows it (§ 8.7)
        if remote:
            meta = self.adapter.write(self.folder, path, up, remote[0])
        else:
            meta = self.adapter.write(self.folder, path, up, create_only=True)
        self._remote[path] = (meta.rev, up)
        self._wrote(meta, up)
        self._eff[path] = data
        self._recompute()
        return raws

    def _append_membership(self, epoch: str, op: dict[str, Any]) -> str:
        # v2 entries in a v2 list not upgraded yet (v2 clients reject v3 entries); the upgrade entry is always v3
        v = 3 if op["op"] == "upgrade" or self.v3 else 2

        def build(seq: int, prev: str) -> list[str]:
            entry = build_membership_entry(self.me.identity, seq=seq, prev=prev, ts=self.now(), epoch=epoch, op=op, v=v)
            return [canonicalize(entry)]

        return self._append("membership", build)[0]

    def _publish_key(self, epoch: str, key: bytes, members: Iterable[str]) -> None:
        kid = key_id(key)
        for mid in sorted(members):
            path = f"keys/{epoch}/{kid}/{mid}.age"
            ident = self._identity(mid)
            if ident is None or path in self._paths:
                continue
            data = wrap_epoch_key(self.me.identity, mid, ident["age_recipient"], self.list_id, epoch, key)
            try:
                self._wrote(self.adapter.write(self.folder, path, data, create_only=True), data)
            except StorageExistsError:  # same path = same key: already done
                self._paths.add(path)
        self._keys.setdefault(epoch, {})[kid] = key

    def maintain(self) -> None:
        """Housekeeping every writer does before writing (FORMAT.md § 7, § 8.4).

        Declares the merge epoch when there are several heads, publishes a key for the current epoch if
        it holds none, and tops up key files of members.
        """
        if self._my_id not in self.ms.members:
            return
        merged = False
        if self.ms.current is None:
            parents = list(self.ms.heads)
            self._append_membership(merge_epoch_id(self.list_id, parents), {"op": "merge", "parents": parents})
            merged = True
        cur = self._node(self.ms.current)
        if cur is None:
            return
        if not self._keys.get(cur.id):
            self._publish_key(cur.id, generate_list_key(), self.ms.members)
        if merged:
            # a merge epoch gets a fresh ntfy topic, like any new epoch
            self._commit(cur, lambda d: set_settings(d, {"ntfy_topic": new_ntfy_topic(), "epoch": cur.id}))
        for epoch, ks in list(self._keys.items()):
            n = self.ms.nodes.get(epoch)
            if n is not None and self._my_id not in n.excluded:
                for key in list(ks.values()):
                    self._publish_key(epoch, key, self.ms.members)

    # ------------------------------------------------------------ admission / members
    def _admissibility(self, member_id: str, fingerprint: str | None = None) -> str | None:
        """None if admissible, otherwise the reason for refusal (FORMAT.md § 8.5)."""
        m = self._members.get(member_id)
        if m is None:
            return "document missing"
        doc, meta = m
        if member_id in self.ms.gone:
            return "member removed"
        acct = next((a for a in doc["accounts"] if a["provider"] == self.adapter.provider), None)
        if acct is None:
            return "no account declared for this provider"
        declared = digest_account(self.list_id, acct)["email_h"]
        if not any(
            i["provider"] == self.adapter.provider and invite_digest(self.list_id, i) == declared
            for i in self.ms.invites
        ):
            return "no valid invitation for this email"
        mb = meta.modified_by if self.adapter.capabilities.attestation else None
        # an attestation that contradicts the document is a refusal, fingerprint or not
        if mb and mb.get("accountId") != acct["account_id"]:
            return "modifiedBy ≠ declared account"
        if mb and mb.get("email") is not None:
            # the storage attests both the account and its address: no human needed (FORMAT.md § 8.5)
            return None if email_digest(self.list_id, mb["email"]) == declared else "modifiedBy.email ≠ declared email"
        # no attestation, or one without the writer's address (it cannot tie the document to the invited address):
        # the admitting member vouches for the identity, out of band
        if fingerprint is None:
            return "fingerprint confirmation required"
        expected = member_fingerprint(from_b64(doc["ed25519_pub"]), doc["age_recipient"])
        return None if fingerprint.lower().split() == expected else "fingerprint mismatch"

    def _require_current(self) -> EpochNode:
        self.maintain()
        cur = self._node(self.ms.current)
        if cur is None or self._my_id not in self.ms.members:
            raise PermissionError("you are not an active member of this list")
        return cur

    def _require_owner(self) -> EpochNode:
        cur = self._require_current()
        if self.ms.owner != self._my_id:
            raise PermissionError("only the owner can do this")
        return cur

    @property
    def _gen(self) -> int:
        """Current ownership generation."""
        return len(self.ms.owners) - 1

    @property
    def owner(self) -> str:
        """Member id of the current owner."""
        return self.ms.owner

    def _membership_heads_of(self, member_id: str, skip: str | None = None) -> Heads:
        """Heads of the membership files of a member's devices (optionally all but one device)."""
        heads = self._heads_of("membership")
        ident = self._identity(member_id)
        devices = [d["device_id"] for d in ident["devices"]] if ident else []
        return {d: heads[d] for d in devices if d in heads and d != skip}

    def admit_pending(self, fingerprints: dict[str, str] | None = None) -> list[str]:
        """Admits consistent invitees: wraps every key held, of every epoch, then writes an admit entry.

        On a storage without attestation nobody is admitted automatically: `fingerprints` maps a member id
        to the six words the admitting member obtained from the invitee out of band.
        """
        cur = self._require_current()
        done: list[str] = []
        for mid in sorted(self._members):
            if mid in self.ms.members or self._admissibility(mid, (fingerprints or {}).get(mid)) is not None:
                continue
            for epoch, ks in list(self._keys.items()):
                for key in list(ks.values()):
                    self._publish_key(epoch, key, [mid])
            self._append_membership(cur.id, {"op": "admit", "member": mid})
            done.append(mid)
        return done

    def admit(self, member_id: str, fingerprint: str | None = None) -> None:
        """Admits one pending member, or raises with the reason (wrong fingerprint, no invitation, ...)."""
        self._require_current()
        if member_id in self.ms.members:
            raise ValueError("already a member")
        why = self._admissibility(member_id, fingerprint)
        if why is not None:
            raise ValueError(f"cannot admit: {why}")
        self.admit_pending({member_id: fingerprint} if fingerprint is not None else None)

    def invite(self, email: str) -> None:
        cur = self._require_current()
        self.adapter.share(self.folder, email)
        p = self.adapter.provider
        if self.v3:
            self._append_membership(
                cur.id, {"op": "invite", "provider": p, "email_h": email_digest(self.list_id, email)}
            )
        else:
            self._append_membership(cur.id, {"op": "invite", "provider": p, "email": email})

    def _account_shared_with_another(self, member_id: str, account_id: str) -> bool:
        """Is this provider account also declared by another current member (an agent on its person's account)?
        Then unsharing it would cut that member off too: the removal only takes the entry (and rotation) effect."""
        for mid in self.ms.members:
            if mid == member_id:
                continue
            ident = self._identity(mid)
            if ident and any(
                a["provider"] == self.adapter.provider and a["account_id"] == account_id for a in ident["accounts"]
            ):
                return True
        return False

    def remove(self, member_id: str, rotate: bool = False) -> str | None:
        """Owner only. Removal = provider unshare + signed entry; no key changes (FORMAT.md § 8.3).

        With `rotate`, also starts a new epoch, which cuts the removed member off cryptographically.
        Returns the new epoch id when rotating, None otherwise.
        """
        cur = self._require_owner()
        if member_id == self._my_id:
            raise ValueError("the owner cannot remove itself: transfer ownership first")
        if member_id not in self.ms.members:
            raise ValueError("unknown or already removed member")
        ident = self._identity(member_id)
        acct = next((a for a in ident["accounts"] if a["provider"] == self.adapter.provider), None) if ident else None
        if acct and not self._account_shared_with_another(member_id, acct["account_id"]):
            # version 2 documents carry no email: find it in the access list by account id
            if not self.email_of(member_id) and self.adapter.capabilities.access_list:
                self.check_access()
            email = self.email_of(member_id)
            if email:
                self.adapter.unshare(self.folder, email)
        op = {"op": "remove", "gen": self._gen, "member": member_id, "seen": self._membership_heads_of(member_id)}
        self._append_membership(cur.id, op)
        return self.rotate() if rotate else None

    def rotate(self) -> str:
        """Owner only. New epoch and key for the current members; gone members are cut at the heads seen now."""
        cur = self._require_owner()
        log_heads = self._heads_of("log")
        cutoff: dict[str, Heads] = {}
        for mid in sorted(self.ms.gone):
            ident = self._identity(mid)
            devices = [d["device_id"] for d in ident["devices"]] if ident else []
            cutoff[mid] = {d: log_heads[d] for d in devices if d in log_heads}
        raw = self._append_membership(cur.id, {"op": "rotate", "gen": self._gen, "cutoff": cutoff})
        epoch = rotate_epoch_id(self.list_id, cur.id, hash_line(raw))
        self._publish_key(epoch, generate_list_key(), self.ms.members)
        self._recompute()
        node = self._node(epoch)
        if node is not None and self.ms.current == epoch:
            self._commit(node, lambda d: set_settings(d, {"ntfy_topic": new_ntfy_topic(), "epoch": epoch}))
        return epoch

    def transfer(self, member_id: str) -> None:
        """Owner only. Hands ownership to a current member."""
        cur = self._require_owner()
        if member_id == self._my_id or member_id not in self.ms.members:
            raise ValueError("ownership can only be transferred to another current member")
        seen = self._membership_heads_of(self._my_id, self.me.device.device_id)
        self._append_membership(cur.id, {"op": "transfer", "gen": self._gen, "member": member_id, "seen": seen})

    def leave(self) -> None:
        """Any member except the owner."""
        cur = self._require_current()
        if self.ms.owner == self._my_id:
            raise PermissionError("the owner cannot leave: transfer ownership first")
        seen = self._membership_heads_of(self._my_id, self.me.device.device_id)
        self._append_membership(cur.id, {"op": "leave", "seen": seen})

    # ------------------------------------------------------------ write
    def _own_checkpoint_state(self) -> tuple[dict[str, Any] | None, int]:
        last: dict[str, Any] | None = None
        ops = 0
        v = self._views.get(self._own_path("log"))
        for ln in v.lines if v else []:
            if ln.line["t"] == "cp":
                last, ops = ln.line, 0
            else:
                ops += 1
        return last, ops

    def transact(self, fn: Callable[[pycrdt.Doc], Any]) -> bool:
        """Applies `fn`; writes a log line (preceded by a checkpoint when due) if the transaction is not empty."""
        return self._commit(self._require_current(), fn)

    def _commit(self, cur: EpochNode, fn: Callable[[pycrdt.Doc], Any]) -> bool:
        key = self._write_key(cur.id)
        if key is None:
            raise PermissionError("key for the current epoch unavailable: cannot write")
        payload = capture_update(self.doc, fn)
        if payload is None:
            return False
        heads = {"log": self._heads_of("log"), "membership": self._heads_of("membership")}
        last, ops = self._own_checkpoint_state()
        last_heads = last["heads"] if last else {"log": {}, "membership": {}}
        due = ops >= CHECKPOINT_EVERY and heads != last_heads

        def build(seq: int, prev: str) -> list[str]:
            out: list[str] = []
            if due:
                out.append(build_checkpoint_line(device=self.me.device, seq=seq, prev=prev, ts=self.now(), heads=heads))
                seq, prev = seq + 1, hash_line(out[0])
            out.append(
                build_op_line(
                    list_id=self.list_id,
                    device=self.me.device,
                    epoch=cur.id,
                    seq=seq,
                    prev=prev,
                    ts=self.now(),
                    key=key,
                    payload=payload,
                )
            )
            return out

        self._append("log", build)
        return True

    def checkpoint(self) -> None:
        """Writes a checkpoint line now (heads of every file this device has accepted)."""
        heads = {"log": self._heads_of("log"), "membership": self._heads_of("membership")}
        self._append(
            "log",
            lambda seq, prev: [
                build_checkpoint_line(device=self.me.device, seq=seq, prev=prev, ts=self.now(), heads=heads)
            ],
        )

    def restore_file(self, path: str) -> None:
        """Explicit restoration of another device's truncated or missing file (FORMAT.md § 10.3).

        Refused unless the remote file is a strict prefix of the local copy. Never called automatically.
        """
        if not RE_FILE.match(path):
            raise ValueError("restore refused: not a log or membership file")
        loc = self.store.get(f"raw/{path}") or b""
        meta = next((m for m in self.adapter.list(self.folder, path.split("/")[0]) if m.path == path), None)
        r = self._logical(path, self.adapter.read(self.folder, path) if meta else None) or b""
        if not (loc.startswith(r) and len(loc) > len(r)):
            raise ValueError("restore refused: the remote file is not a strict prefix of the local copy")
        if meta:
            self.adapter.write(self.folder, path, self._to_folder(path, loc), meta.rev)
        else:
            self.adapter.write(self.folder, path, self._to_folder(path, loc), create_only=True)

    # ------------------------------------------------------------ read
    def state(self) -> dict[str, Any]:
        return doc_state(self.doc, self.app)

    def state_json(self) -> str:
        return doc_state_json(self.doc, self.app)

    def has_key(self, epoch: str | None = None) -> bool:
        """Does this client hold a key of the epoch (default: the current one)?"""
        e = epoch if epoch is not None else self.ms.current
        return e is not None and bool(self._keys.get(e))

    def list_name(self) -> str:
        return decrypt_list_name(self.manifest, self._keys[self.ms.genesis][self.manifest["name"]["kid"]])

    def identity_known(self, member_id: str) -> bool:
        """Is a member document (in the folder or archived) known for this member?"""
        return self._identity(member_id) is not None

    def member_doc(self, member_id: str) -> dict[str, Any] | None:
        """The member's document in the folder, else an archived one."""
        m = self._members.get(member_id)
        if m:
            return m[0]
        docs = self._archived_docs(member_id)
        return docs[0] if docs else None
