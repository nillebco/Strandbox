"""Format v2 sync engine (FORMAT.md § 7–10). Mirrors packages/core/src/engine.ts.

Generic over the Y.Doc: it never looks inside the application roots.
"""

import contextlib
import json
import re
from collections.abc import Callable, Iterable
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
    EntryMeta,
    EpochNode,
    MembershipState,
    build_membership_entry,
    compute_membership,
    validate_membership_file,
)
from .storage import FileMeta, FolderRef, LocalStore, MemoryStore, StorageAdapter, StorageExistsError
from .ydoc import AppSpec, apply_updates, capture_update, doc_state, doc_state_json, new_doc, set_settings

DEFAULT_NTFY = "https://ntfy.sh"
CHECKPOINT_EVERY = 16
RE_MEMBER = re.compile(r"^members/([a-z2-7]+)\.json$")
RE_FILE = re.compile(r"^(log|membership)/(d_[a-z2-7]+)\.jsonl$")
RE_KEY = re.compile(r"^keys/(e_[a-z2-7]{32})/(k_[a-z2-7]{16})/([a-z2-7]+)\.age$")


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
    email: str = ""  # as declared by the member for this provider; not verified on a storage without attestation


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
    ):
        self.adapter = adapter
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
        self._eff: dict[str, bytes] = {}
        self._views: dict[str, _View] = {}
        self._keys: dict[str, dict[str, bytes]] = {}
        self._bad_key_files: set[str] = set()
        self._applied: dict[str, bytes] = {}
        self._fetch_issues: list[Issue] = []
        self._issues: list[Issue] = []
        self._repaired: list[str] = []
        self._access_warnings: list[dict[str, str]] | None = [] if adapter.capabilities.access_list else None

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
    ) -> "ListEngine":
        folder = adapter.create_folder(name)
        e = cls(adapter, folder, me, app, now, store)
        list_id = new_list_id()
        genesis = genesis_epoch_id(list_id)
        key = generate_list_key()
        e.manifest = build_manifest(me.identity, list_id, now(), name, key, app.id, app.schema)
        adapter.write(folder, "list.json", _enc(e.manifest), create_only=True)
        e._write_own_member_doc()
        wrapped = wrap_epoch_key(me.identity, me.identity.member_id, me.identity.age_recipient, list_id, genesis, key)
        adapter.write(folder, f"keys/{genesis}/{key_id(key)}/{me.identity.member_id}.age", wrapped, create_only=True)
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
    ) -> "ListEngine":
        """Opens a v2 list. Refuses (UnsupportedAppError), before any write, if the application or schema differs."""
        e = cls(adapter, folder, me, app, now, store)
        e.manifest = parse_manifest(json.loads(adapter.read(folder, "list.json")))
        assert_app_supported(e.manifest, app.id, app.schema)
        e.sync()
        mine = e._members.get(e._my_id)
        if mine is None or not any(d["device_id"] == me.device.device_id for d in mine[0]["devices"]):
            e._write_own_member_doc()
            e.sync()
        return e

    def _write_own_member_doc(self) -> None:
        acct = self.adapter.account()
        existing = self._members.get(self._my_id)
        accounts = [{"provider": self.adapter.provider, "account_id": acct["accountId"], "email": acct["email"]}] + [
            a for a in self.me.extra_accounts if a["provider"] != self.adapter.provider
        ]
        devices = list(existing[0]["devices"]) if existing else []
        if not any(d["device_id"] == self.me.device.device_id for d in devices):
            devices.append(device_entry(self.me.device, self.now()))
        doc = build_member_doc(self.me.identity, accounts, devices)
        path = f"members/{self._my_id}.json"
        if existing:
            self.adapter.write(self.folder, path, _enc(doc), existing[1].rev)
        else:
            self.adapter.write(self.folder, path, _enc(doc), create_only=True)

    # ------------------------------------------------------------ sync
    def sync(self) -> SyncReport:
        """Reads the folder, reconciles it with the local copy (repairing own files) and recomputes everything."""
        self._fetch()
        self._recompute()
        return self.report()

    def _fetch(self) -> None:
        self._listing = self.adapter.list(self.folder, "")
        self._paths = {m.path for m in self._listing}
        self._load_members()
        creator = self._members.get(self.manifest["creator"])
        if creator is None:
            raise ValueError("list.json: creator's member document not found")
        if not verify_manifest(self.manifest, from_b64(creator[0]["ed25519_pub"])):
            raise ValueError("list.json: invalid signature")

        by_path = {m.path: m for m in self._listing}
        local = [k[4:] for k in self.store.keys("raw/")]
        self._fetch_issues = []
        self._repaired = []
        # § 10.4: conflict copies left by a sync client are reported and otherwise ignored
        for path in sorted(getattr(self.adapter, "conflict_copies", lambda _f: [])(self.folder)):
            self._fetch_issues.append(Issue(path, "conflict copy"))
        for path in sorted({p for p in by_path if RE_FILE.match(p)} | set(local)):
            meta = by_path.get(path)
            r: bytes | None = None
            if meta is not None:
                c = self._remote.get(path)
                r = c[1] if c and c[0] == meta.rev else self.adapter.read(self.folder, path)
                self._remote[path] = (meta.rev, r)
            else:
                self._remote.pop(path, None)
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
                if meta is not None:
                    w = self.adapter.write(self.folder, path, loc, meta.rev)
                else:
                    w = self.adapter.write(self.folder, path, loc, create_only=True)
                self._remote[path] = (w.rev, loc)
                self._paths.add(path)
                self._repaired.append(path)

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
                doc = validate_member_doc(json.loads(self.adapter.read(self.folder, meta.path)), mid)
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

    def _device_owner(self, device_id: str) -> tuple[str, bytes] | None:
        for mid, (doc, _) in self._members.items():
            for d in doc["devices"]:
                if d["device_id"] == device_id:
                    return mid, from_b64(d["ed25519_pub"])
        return None

    def _keep_local(self, path: str, valid: bytes) -> None:
        if len(valid) > len(self.store.get(f"raw/{path}") or b""):
            self.store.put(f"raw/{path}", valid)

    def _recompute(self) -> None:
        """Recomputes membership, keys, accepted lines and the document from the effective file contents."""
        issues: list[Issue] = [Issue(p, b[1]) for p, b in self._bad_members.items()] + list(self._fetch_issues)
        views: dict[str, _View] = {}

        def resolve(by: str) -> tuple[bytes, set[str]] | None:
            m = self._members.get(by)
            if m is None:
                return None
            return from_b64(m[0]["ed25519_pub"]), {d["device_id"] for d in m[0]["devices"]}

        paths = sorted(self._eff)
        metas: list[EntryMeta] = []
        line_of: dict[int, int] = {}
        for path in paths:
            kind, device = RE_FILE.match(path).groups()  # type: ignore[union-attr]
            if kind != "membership":
                continue
            data = self._eff[path]
            r = validate_membership_file(data, initial_cursor("membership", self.list_id, device), device, resolve)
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
        for path in sorted(self._paths):
            m = RE_KEY.match(path)
            if not m or m.group(3) != self._my_id or path in self._bad_key_files:
                continue
            epoch, kid = m.group(1), m.group(2)
            node = self.ms.nodes.get(epoch)
            if node is None or kid in self._keys.get(epoch, {}):
                continue
            try:
                key, by = unwrap_epoch_key(
                    self.me.identity,
                    self.adapter.read(self.folder, path),
                    self.list_id,
                    epoch,
                    kid,
                    lambda mid: from_b64(self._members[mid][0]["ed25519_pub"]) if mid in self._members else None,
                )
            except Exception:  # noqa: BLE001 - never any detail about the secret
                self._bad_key_files.add(path)
                continue
            if by not in self.ms.admitted or by in node.excluded:
                continue  # the wrapper may be admitted by entries not read yet
            self._keys.setdefault(epoch, {})[kid] = key

    def _declared_email(self, member_id: str) -> str:
        m = self._members.get(member_id)
        acct = next((a for a in m[0]["accounts"] if a["provider"] == self.adapter.provider), None) if m else None
        return acct["email"] if acct else ""

    def report(self) -> SyncReport:
        pending = []
        for mid in sorted(self._members):
            if mid not in self.ms.members and mid not in self.ms.gone:
                why = self._admissibility(mid)
                pending.append(PendingMember(mid, why is None, why or "ok", self._declared_email(mid)))
        return SyncReport(
            epoch=self.ms.current,
            heads=list(self.ms.heads),
            owner=self.ms.owner,
            active=sorted(self.ms.members),
            issues=list(self._issues),
            pending=pending,
            access_without_key=self._access_warnings,
            repaired=list(self._repaired),
        )

    def check_access(self) -> list[dict[str, str]] | None:
        """Accounts with access that are not members, or None when the storage has no access list."""
        if not self.adapter.capabilities.access_list:
            self._access_warnings = None
            return None
        known = {
            a["account_id"]
            for mid in self.ms.members
            for a in (self._members[mid][0]["accounts"] if mid in self._members else [])
            if a["provider"] == self.adapter.provider
        }
        self._access_warnings = [a for a in self.adapter.list_access(self.folder) if a["accountId"] not in known]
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
        if remote:
            meta = self.adapter.write(self.folder, path, data, remote[0])
        else:
            meta = self.adapter.write(self.folder, path, data, create_only=True)
        self._remote[path] = (meta.rev, data)
        self._paths.add(path)
        self._eff[path] = data
        self._recompute()
        return raws

    def _append_membership(self, epoch: str, op: dict[str, Any]) -> str:
        def build(seq: int, prev: str) -> list[str]:
            entry = build_membership_entry(self.me.identity, seq=seq, prev=prev, ts=self.now(), epoch=epoch, op=op)
            return [canonicalize(entry)]

        return self._append("membership", build)[0]

    def _publish_key(self, epoch: str, key: bytes, members: Iterable[str]) -> None:
        kid = key_id(key)
        for mid in sorted(members):
            path = f"keys/{epoch}/{kid}/{mid}.age"
            m = self._members.get(mid)
            if m is None or path in self._paths:
                continue
            data = wrap_epoch_key(self.me.identity, mid, m[0]["age_recipient"], self.list_id, epoch, key)
            with contextlib.suppress(StorageExistsError):  # same path = same key: already done
                self.adapter.write(self.folder, path, data, create_only=True)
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
        if not any(
            i["provider"] == self.adapter.provider and i["email"].lower() == acct["email"].lower()
            for i in self.ms.invites
        ):
            return "no valid invitation for this email"
        if not self.adapter.capabilities.attestation:
            # no provider attestation: the admitting member vouches for the identity, out of band
            if fingerprint is None:
                return "fingerprint confirmation required"
            expected = member_fingerprint(from_b64(doc["ed25519_pub"]), doc["age_recipient"])
            return None if fingerprint.lower().split() == expected else "fingerprint mismatch"
        mb = meta.modified_by
        if not mb or mb.get("accountId") != acct["account_id"]:
            return "modifiedBy ≠ declared account"
        if mb.get("email") is not None and mb["email"].lower() != acct["email"].lower():
            return "modifiedBy.email ≠ declared email"
        return None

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
        m = self._members.get(member_id)
        devices = [d["device_id"] for d in m[0]["devices"]] if m else []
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
        self._append_membership(cur.id, {"op": "invite", "provider": self.adapter.provider, "email": email})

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
        target = self._members.get(member_id)
        for a in target[0]["accounts"] if target else []:
            if a["provider"] == self.adapter.provider:
                self.adapter.unshare(self.folder, a["email"])
        op = {"op": "remove", "gen": self._gen, "member": member_id, "seen": self._membership_heads_of(member_id)}
        self._append_membership(cur.id, op)
        return self.rotate() if rotate else None

    def rotate(self) -> str:
        """Owner only. New epoch and key for the current members; gone members are cut at the heads seen now."""
        cur = self._require_owner()
        log_heads = self._heads_of("log")
        cutoff: dict[str, Heads] = {}
        for mid in sorted(self.ms.gone):
            m = self._members.get(mid)
            devices = [d["device_id"] for d in m[0]["devices"]] if m else []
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
        ks = self._keys.get(cur.id) or {}
        if not ks:
            raise PermissionError("key for the current epoch unavailable: cannot write")
        key = ks[min(ks)]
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
        r = self.adapter.read(self.folder, path) if meta else b""
        if not (loc.startswith(r) and len(loc) > len(r)):
            raise ValueError("restore refused: the remote file is not a strict prefix of the local copy")
        if meta:
            self.adapter.write(self.folder, path, loc, meta.rev)
        else:
            self.adapter.write(self.folder, path, loc, create_only=True)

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

    def member_doc(self, member_id: str) -> dict[str, Any] | None:
        m = self._members.get(member_id)
        return m[0] if m else None
