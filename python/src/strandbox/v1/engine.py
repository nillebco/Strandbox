"""Python sync engine: same logic as packages/core/src/engine.ts."""

import contextlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import pycrdt

from ..encoding import from_b64, utf8
from ..ids import new_list_id, new_ntfy_topic
from ..jcs import canonicalize
from ..keys import (
    DeviceKey,
    MemberIdentity,
    generate_list_key,
    unwrap_list_key,
    wrap_list_key,
)
from ..storage import FileMeta, FolderRef, StorageAdapter
from ..ydoc import AppSpec, apply_updates, capture_update, doc_state, doc_state_json, new_doc, set_settings
from .log import (
    ChainCursor,
    build_log_line,
    decrypt_log_line,
    initial_cursor,
    validate_log_file,
)
from .members import (
    assert_app_supported,
    build_manifest,
    build_member_doc,
    decrypt_list_name,
    device_entry,
    parse_manifest,
    validate_member_doc,
    verify_manifest,
)
from .membership import (
    MembershipState,
    build_membership_entry,
    compute_membership,
    validate_membership_file,
)


def _refuse_write() -> None:
    """Format v1 is frozen: this engine only reads."""
    raise PermissionError("format v1 is read-only")


DEFAULT_NTFY = "https://ntfy.sh"
RE_MEMBER = re.compile(r"^members/([a-z2-7]+)\.json$")
RE_MEMBERSHIP = re.compile(r"^membership/(d_[a-z2-7]+)\.jsonl$")
RE_LOG = re.compile(r"^log/(d_[a-z2-7]+)\.jsonl$")


def iso_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _enc(o: Any) -> bytes:
    return utf8(canonicalize(o) + "\n")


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


@dataclass
class PendingMember:
    member_id: str
    admissible: bool
    reason: str


@dataclass
class SyncReport:
    epoch: int
    active: list[str]
    issues: list[Issue]
    pending: list[PendingMember]
    access_without_key: list[dict[str, str]]


@dataclass
class _FileState:
    cursor: ChainCursor
    rev: str | None = None
    issue: Issue | None = None


@dataclass
class _OwnFile:
    data: bytes
    cursor: ChainCursor
    rev: str | None = None


class ListEngine:
    def __init__(
        self,
        adapter: StorageAdapter,
        folder: FolderRef,
        me: Me,
        app: AppSpec,
        now: Callable[[], str] = iso_now,
    ):
        self.app = app
        self.adapter = adapter
        self.folder = folder
        self.me = me
        self.now = now
        self.doc: pycrdt.Doc = new_doc(app)
        self.manifest: dict[str, Any] = {}
        self._members: dict[str, tuple[dict[str, Any], FileMeta]] = {}
        self._member_issues: list[Issue] = []
        self._membership_bytes: dict[str, tuple[str, bytes]] = {}
        self._membership_issues: list[Issue] = []
        self._entries: list[dict[str, Any]] = []
        self._logs: dict[str, _FileState] = {}
        self._keys: dict[int, bytes] = {}
        self.ms: MembershipState
        self._listing: list[FileMeta] = []
        self._access_warnings: list[dict[str, str]] = []
        # every update applied so far (pycrdt workaround, see ydoc.apply_updates)
        self._payloads: list[bytes] = []

    # ------------------------------------------------------------ properties
    @property
    def list_id(self) -> str:
        return self.manifest["list_id"]

    @property
    def epoch(self) -> int:
        return self.ms.current_epoch

    @property
    def _log_path(self) -> str:
        return f"log/{self.me.device.device_id}.jsonl"

    @property
    def _membership_path(self) -> str:
        return f"membership/{self.me.device.device_id}.jsonl"

    def _init_own(self) -> None:
        d = self.me.device.device_id
        self._own_log = _OwnFile(b"", initial_cursor("log", self.list_id, d))
        self._own_membership = _OwnFile(b"", initial_cursor("membership", self.list_id, d))

    # ------------------------------------------------------------ create / open
    @classmethod
    def create(
        cls, adapter: StorageAdapter, me: Me, app: AppSpec, name: str, now: Callable[[], str] = iso_now
    ) -> "ListEngine":
        _refuse_write()
        folder = adapter.create_folder(name)
        e = cls(adapter, folder, me, app, now)
        list_id = new_list_id()
        key1 = generate_list_key()
        e.manifest = build_manifest(me.identity, list_id, now(), name, key1, app.id, app.schema)
        adapter.write(folder, "list.json", _enc(e.manifest))
        e._write_own_member_doc()
        adapter.write(
            folder,
            f"keys/1/{me.identity.member_id}.age",
            wrap_list_key(me.identity, me.identity.member_id, me.identity.age_recipient, list_id, 1, key1),
        )
        e._keys[1] = key1
        e._init_own()
        e.sync()
        e.transact(
            lambda d: set_settings(
                d, {"name": name, "ntfy_server": DEFAULT_NTFY, "ntfy_topic": new_ntfy_topic(), "epoch": 1}
            )
        )
        return e

    @classmethod
    def open(
        cls,
        adapter: StorageAdapter,
        folder: FolderRef,
        me: Me,
        app: AppSpec,
        now: Callable[[], str] = iso_now,
    ) -> "ListEngine":
        """Refuses (UnsupportedAppError), before any write, if the application or schema differs."""
        e = cls(adapter, folder, me, app, now)
        e.manifest = parse_manifest(json.loads(adapter.read(folder, "list.json")))
        assert_app_supported(e.manifest, app.id, app.schema)
        e._init_own()
        e.sync()
        return e

    def _write_own_member_doc(self) -> None:
        _refuse_write()
        mid = self.me.identity.member_id
        acct = self.adapter.account()
        existing = self._members.get(mid)
        accounts = [{"provider": self.adapter.provider, "account_id": acct["accountId"], "email": acct["email"]}] + [
            a for a in self.me.extra_accounts if a["provider"] != self.adapter.provider
        ]
        devices = list(existing[0]["devices"]) if existing else []
        if not any(d["device_id"] == self.me.device.device_id for d in devices):
            devices.append(device_entry(self.me.device, self.now()))
        doc = build_member_doc(self.me.identity, accounts, devices)
        self.adapter.write(self.folder, f"members/{mid}.json", _enc(doc), existing[1].rev if existing else None)

    # ------------------------------------------------------------ sync
    def sync(self) -> SyncReport:
        self._listing = self.adapter.list(self.folder, "")
        paths = {m.path for m in self._listing}
        self._load_members()
        creator = self._members.get(self.manifest["creator"])
        if creator is None:
            raise ValueError("list.json: creator's member document not found")
        if not verify_manifest(self.manifest, from_b64(creator[0]["ed25519_pub"])):
            raise ValueError("list.json: invalid signature")
        self._load_membership()
        self._load_keys(paths)
        self._load_logs()
        return self.report()

    def _read(self, path: str) -> bytes:
        return self.adapter.read(self.folder, path)

    def _load_members(self) -> None:
        self._member_issues = []
        seen: set[str] = set()
        for meta in self._listing:
            m = RE_MEMBER.match(meta.path)
            if not m:
                continue
            mid = m.group(1)
            seen.add(mid)
            cached = self._members.get(mid)
            if cached and cached[1].rev == meta.rev:
                continue
            try:
                doc = validate_member_doc(json.loads(self._read(meta.path)), mid)
                self._members[mid] = (doc, meta)
            except Exception as e:  # noqa: BLE001
                self._members.pop(mid, None)
                self._member_issues.append(Issue(meta.path, str(e)))
        for mid in list(self._members):
            if mid not in seen:
                del self._members[mid]

    def _device_owner(self, device_id: str) -> tuple[str, bytes] | None:
        for mid, (doc, _) in self._members.items():
            for d in doc["devices"]:
                if d["device_id"] == device_id:
                    return mid, from_b64(d["ed25519_pub"])
        return None

    def _load_membership(self) -> None:
        for meta in self._listing:
            if RE_MEMBERSHIP.match(meta.path):
                c = self._membership_bytes.get(meta.path)
                if c is None or c[0] != meta.rev:
                    self._membership_bytes[meta.path] = (meta.rev, self._read(meta.path))

        def resolve(by: str) -> tuple[bytes, set[str]] | None:
            m = self._members.get(by)
            if m is None:
                return None
            return from_b64(m[0]["ed25519_pub"]), {d["device_id"] for d in m[0]["devices"]}

        self._entries = []
        self._membership_issues = []
        for path, (rev, data) in self._membership_bytes.items():
            device_id = path[len("membership/") : -len(".jsonl")]
            r = validate_membership_file(
                data, initial_cursor("membership", self.list_id, device_id), device_id, resolve
            )
            self._entries.extend(v.line for v in r.valid)
            if r.issue:
                self._membership_issues.append(Issue(path, r.issue[1], r.issue[0]))
            if device_id == self.me.device.device_id:
                self._own_membership = _OwnFile(data, r.cursor, rev)
        self.ms = compute_membership(self.manifest["creator"], self._entries)

    def _wrapper_pub(self, member_id: str, epoch: int) -> bytes | None:
        if member_id not in self.ms.admitted:
            return None
        r = self.ms.removed_at.get(member_id)
        if r is not None and epoch >= r:
            return None
        m = self._members.get(member_id)
        return from_b64(m[0]["ed25519_pub"]) if m else None

    def _load_keys(self, paths: set[str]) -> None:
        for e in range(1, self.ms.current_epoch + 1):
            if e in self._keys:
                continue
            path = f"keys/{e}/{self.me.identity.member_id}.age"
            if path not in paths:
                continue
            with contextlib.suppress(Exception):  # never any detail about the secret
                self._keys[e] = unwrap_list_key(
                    self.me.identity,
                    self._read(path),
                    self.list_id,
                    e,
                    lambda mid, ep=e: self._wrapper_pub(mid, ep),
                )

    def _load_logs(self) -> None:
        before = len(self._payloads)
        self._load_logs_inner()
        if len(self._payloads) > before:
            apply_updates(self.doc, self._payloads, self.app)

    def _load_logs_inner(self) -> None:
        for meta in self._listing:
            m = RE_LOG.match(meta.path)
            if not m:
                continue
            device_id = m.group(1)
            st = self._logs.get(meta.path)
            if st is None:
                st = _FileState(initial_cursor("log", self.list_id, device_id))
                self._logs[meta.path] = st
            if st.rev == meta.rev:
                continue
            owner = self._device_owner(device_id)
            if owner is None or owner[0] not in self.ms.admitted:
                continue
            data = self._read(meta.path)
            r = validate_log_file(data, st.cursor, owner[1])
            removed_at = self.ms.removed_at.get(owner[0])
            pending = stop = False
            for v in r.valid:
                if removed_at is not None and v.line["epoch"] >= removed_at:
                    stop = True
                    break
                key = self._keys.get(v.line["epoch"])
                if key is None:
                    pending = True
                    break
                try:
                    payload = decrypt_log_line(v.line, key, self.list_id, device_id)
                except Exception:  # noqa: BLE001
                    st.issue = Issue(meta.path, "decryption failed", v.index)
                    stop = True
                    break
                try:
                    self.doc.apply_update(payload)
                except Exception:  # noqa: BLE001
                    st.issue = Issue(meta.path, "invalid Yjs update", v.index)
                    stop = True
                    break
                self._payloads.append(payload)
                st.cursor = v.cursor_after
            if not stop and not pending and r.issue:
                st.issue = Issue(meta.path, r.issue[1], r.issue[0])
            if not pending:
                st.rev = meta.rev
            if device_id == self.me.device.device_id:
                self._own_log = _OwnFile(data, st.cursor, meta.rev)

    def report(self) -> SyncReport:
        issues = [*self._member_issues, *self._membership_issues]
        issues += [st.issue for st in self._logs.values() if st.issue]
        pending = []
        for mid in self._members:
            if mid not in self.ms.admitted:
                why = self._admissibility(mid)
                pending.append(PendingMember(mid, why is None, why or "ok"))
        return SyncReport(self.ms.current_epoch, sorted(self.ms.active), issues, pending, self._access_warnings)

    def check_access(self) -> list[dict[str, str]]:
        known = {
            a["account_id"]
            for mid in self.ms.active
            for a in (self._members[mid][0]["accounts"] if mid in self._members else [])
            if a["provider"] == self.adapter.provider
        }
        self._access_warnings = [a for a in self.adapter.list_access(self.folder) if a["accountId"] not in known]
        return self._access_warnings

    # ------------------------------------------------------------ admission / members
    def _admissibility(self, member_id: str) -> str | None:
        m = self._members.get(member_id)
        if m is None:
            return "document missing"
        doc, meta = m
        if member_id in self.ms.removed_at:
            return "member removed"
        acct = next((a for a in doc["accounts"] if a["provider"] == self.adapter.provider), None)
        if acct is None:
            return "no account declared for this provider"
        mb = meta.modified_by
        if not mb or mb.get("accountId") != acct["account_id"]:
            return "modifiedBy ≠ declared account"
        if mb.get("email") is not None and mb["email"].lower() != acct["email"].lower():
            return "modifiedBy.email ≠ declared email"
        if not any(
            i["provider"] == self.adapter.provider and i["email"].lower() == acct["email"].lower()
            for i in self.ms.invites
        ):
            return "no valid invitation for this email"
        return None

    def _require_active(self) -> None:
        if self.me.identity.member_id not in self.ms.active:
            raise PermissionError("you are not an active member of this list")

    def admit_pending(self) -> list[str]:
        _refuse_write()
        self._require_active()
        done: list[str] = []
        paths = {m.path for m in self._listing}
        for mid, (doc, _) in list(self._members.items()):
            if mid in self.ms.admitted or self._admissibility(mid) is not None:
                continue
            for epoch, key in sorted(self._keys.items()):
                path = f"keys/{epoch}/{mid}.age"
                if path in paths:
                    continue
                data = wrap_list_key(self.me.identity, mid, doc["age_recipient"], self.list_id, epoch, key)
                self.adapter.write(self.folder, path, data)
            self._append_membership({"op": "admit", "member": mid})
            done.append(mid)
        if done:
            self.sync()
        return done

    def invite(self, email: str) -> None:
        _refuse_write()
        self._require_active()
        self.adapter.share(self.folder, email)
        self._append_membership({"op": "invite", "provider": self.adapter.provider, "email": email})

    def remove(self, member_id: str) -> int:
        _refuse_write()
        self._require_active()
        if member_id not in self.ms.active:
            raise ValueError("unknown or already removed member")
        target = self._members.get(member_id)
        for a in target[0]["accounts"] if target else []:
            if a["provider"] == self.adapter.provider:
                self.adapter.unshare(self.folder, a["email"])
        new_epoch = self.ms.current_epoch + 1
        key = generate_list_key()
        for mid in sorted(self.ms.active):
            if mid == member_id or mid not in self._members:
                continue
            doc = self._members[mid][0]
            data = wrap_list_key(self.me.identity, mid, doc["age_recipient"], self.list_id, new_epoch, key)
            self.adapter.write(self.folder, f"keys/{new_epoch}/{mid}.age", data)
        self._append_membership({"op": "remove", "member": member_id, "new_epoch": new_epoch})
        self._keys[new_epoch] = key
        self.sync()
        self.transact(lambda d: set_settings(d, {"ntfy_topic": new_ntfy_topic(), "epoch": new_epoch}))
        return new_epoch

    def _append_membership(self, op: dict[str, Any]) -> None:
        _refuse_write()
        c = self._own_membership.cursor
        entry = build_membership_entry(
            self.me.identity,
            seq=c.last_seq + 1,
            prev=c.prev,
            ts=self.now(),
            epoch=self.ms.current_epoch,
            op=op,
        )
        data = self._own_membership.data + _enc(entry)
        meta = self.adapter.write(self.folder, self._membership_path, data, self._own_membership.rev)
        self._membership_bytes[self._membership_path] = (meta.rev, data)
        self._load_membership()

    # ------------------------------------------------------------ write
    def transact(self, fn: Callable[[pycrdt.Doc], Any]) -> bool:
        _refuse_write()
        payload = capture_update(self.doc, fn)
        if payload is None:
            return False
        self._payloads.append(payload)
        epoch = self.ms.current_epoch
        key = self._keys.get(epoch)
        if key is None:
            raise PermissionError(f"key for epoch {epoch} unavailable: cannot write")
        c = self._own_log.cursor
        raw = build_log_line(
            list_id=self.list_id,
            device=self.me.device,
            epoch=epoch,
            seq=c.last_seq + 1,
            prev=c.prev,
            ts=self.now(),
            key=key,
            payload=payload,
        )
        data = self._own_log.data + utf8(raw + "\n")
        meta = self.adapter.write(self.folder, self._log_path, data, self._own_log.rev)
        r = validate_log_file(data, c, self.me.device.pub)
        self._own_log = _OwnFile(data, r.cursor, meta.rev)
        self._logs[self._log_path] = _FileState(r.cursor, meta.rev)
        return True

    # ------------------------------------------------------------ read
    def state(self) -> dict[str, Any]:
        return doc_state(self.doc, self.app)

    def state_json(self) -> str:
        return doc_state_json(self.doc, self.app)

    def has_key(self, epoch: int) -> bool:
        return epoch in self._keys

    def list_name(self) -> str:
        return decrypt_list_name(self.manifest, self._keys[self.manifest["name"]["epoch"]])

    def member_doc(self, member_id: str) -> dict[str, Any] | None:
        m = self._members.get(member_id)
        return m[0] if m else None
