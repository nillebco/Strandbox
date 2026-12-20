"""Format v2 membership: entries, content-addressed epochs, deterministic state (FORMAT.md § 8).

Mirrors packages/core/src/membership.ts.
"""

import re
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .keys import MemberIdentity, genesis_epoch_id, merge_epoch_id, remove_epoch_id
from .log import FORMAT_VERSION, ChainCursor, ChainResult, is_heads, is_hex64, is_int, validate_chain, within
from .primitives import sign_object, verify_object

BASE = {"v", "seq", "prev", "ts", "epoch", "by", "op", "sig"}
EXTRA = {
    "invite": {"provider", "email"},
    "admit": {"member"},
    "remove": {"member", "seen", "cutoff"},
    "merge": {"parents"},
}
_RE_EPOCH = re.compile(r"^e_[a-z2-7]{32}$")

AuthorResolver = Callable[[str], tuple[bytes, set[str]] | None]


def build_membership_entry(
    ident: MemberIdentity, *, seq: int, prev: str, ts: str, epoch: str, op: dict[str, Any]
) -> dict[str, Any]:
    entry = {"v": 2, "seq": seq, "prev": prev, "ts": ts, "epoch": epoch, "by": ident.member_id, **op}
    return sign_object("membership", entry, ident.ed_seed, 2)


def _is_epoch_id(x: Any) -> bool:
    return isinstance(x, str) and bool(_RE_EPOCH.match(x))


def check_membership_entry(o: dict[str, Any], device_id: str, resolve: AuthorResolver) -> dict[str, Any]:
    extra = EXTRA.get(o.get("op"))  # type: ignore[arg-type]
    if extra is None:
        raise ValueError("unknown op")
    if set(o) != BASE | extra:
        raise ValueError("unexpected fields")
    if o["v"] != FORMAT_VERSION:
        raise ValueError("unknown entry version")
    if (
        not is_int(o["seq"], 1)
        or not _is_epoch_id(o["epoch"])
        or not is_hex64(o["prev"])
        or not isinstance(o["ts"], str)
        or not isinstance(o["by"], str)
    ):
        raise ValueError("invalid fields")
    if o["op"] == "invite" and not (isinstance(o["provider"], str) and isinstance(o["email"], str)):
        raise ValueError("invalid invite")
    if o["op"] in ("admit", "remove") and not isinstance(o["member"], str):
        raise ValueError("invalid member")
    if o["op"] == "remove" and not (is_heads(o["seen"]) and is_heads(o["cutoff"])):
        raise ValueError("invalid seen/cutoff")
    if o["op"] == "merge":
        p = o["parents"]
        if (
            not isinstance(p, list)
            or len(p) < 2
            or not all(_is_epoch_id(x) for x in p)
            or any(not p[i - 1] < p[i] for i in range(1, len(p)))
        ):
            raise ValueError("invalid parents")
    author = resolve(o["by"])
    if author is None:
        raise ValueError("unknown author")
    pub, devices = author
    if device_id not in devices:
        raise ValueError("device not listed for the author")
    if not verify_object("membership", o, pub, 2):
        raise ValueError("invalid signature")
    return o


def validate_membership_file(data: bytes, start: ChainCursor, device_id: str, resolve: AuthorResolver) -> ChainResult:
    return validate_chain(data, start, lambda o: check_membership_entry(o, device_id, resolve))


@dataclass(eq=False)
class EntryMeta:
    """A chain-valid entry with where it comes from."""

    entry: dict[str, Any]
    device: str
    hash: str


@dataclass(eq=False)
class EpochNode:
    id: str
    kind: str  # "genesis" | "remove" | "merge"
    parents: list[str]
    base: set[str] = field(default_factory=set)
    members: set[str] = field(default_factory=set)
    removed: set[str] = field(default_factory=set)
    cause: EntryMeta | None = None


@dataclass
class MembershipState:
    genesis: str
    nodes: dict[str, EpochNode]
    ignored: set[str]
    heads: list[str]
    current: str | None
    invites: list[EntryMeta]
    removals: list[EntryMeta]
    superseders: dict[str, list[tuple[str, int]]]


def _entry_within(m: EntryMeta, r: EntryMeta) -> bool:
    if m.device == r.device:
        return m.entry["seq"] < r.entry["seq"]
    return within(r.entry["seen"], m.device, m.entry["seq"])


def compute_membership(list_id: str, creator: str, metas: list[EntryMeta]) -> MembershipState:
    """Deterministic membership state: least fixed point of FORMAT.md § 8.2, then § 8.3 and § 8.4."""
    genesis = genesis_epoch_id(list_id)
    nodes: dict[str, EpochNode] = {genesis: EpochNode(genesis, "genesis", [], {creator}, {creator}, set())}
    accepted: list[EntryMeta] = []
    done: set[int] = set()
    admits_at: dict[str, list[EntryMeta]] = {}

    def recompute() -> None:
        for n in nodes.values():
            if n.kind == "remove":
                r = n.cause
                assert r is not None
                p = nodes[n.parents[0]]
                n.base = set(p.base)
                for a in admits_at.get(p.id, []):
                    if _entry_within(a, r) and a.entry["member"] not in p.removed:
                        n.base.add(a.entry["member"])
                n.base.discard(r.entry["member"])
            elif n.kind == "merge":
                ps = [nodes[i] for i in n.parents]
                n.base = {m for m in ps[0].members if all(m in p.members for p in ps)}
            n.members = set(n.base)
            for a in admits_at.get(n.id, []):
                if a.entry["member"] not in n.removed:
                    n.members.add(a.entry["member"])

    changed = True
    while changed:
        changed = False
        for i, m in enumerate(metas):
            if i in done:
                continue
            e = m.entry
            if e["op"] == "merge":
                ps = [nodes.get(x) for x in e["parents"]]
                if any(p is None for p in ps) or merge_epoch_id(list_id, e["parents"]) != e["epoch"]:
                    continue
                if not all(e["by"] in p.members for p in ps):  # type: ignore[union-attr]
                    continue
                if e["epoch"] not in nodes:
                    removed: set[str] = set()
                    for p in ps:
                        removed |= p.removed  # type: ignore[union-attr]
                    nodes[e["epoch"]] = EpochNode(e["epoch"], "merge", list(e["parents"]), removed=removed)
            else:
                p = nodes.get(e["epoch"])
                if p is None or e["by"] not in p.members:
                    continue
                if e["op"] == "admit":
                    admits_at.setdefault(p.id, []).append(m)
                elif e["op"] == "remove":
                    nid = remove_epoch_id(list_id, e["epoch"], m.hash)
                    nodes[nid] = EpochNode(nid, "remove", [p.id], removed=p.removed | {e["member"]}, cause=m)
            done.add(i)
            accepted.append(m)
            changed = True
        if changed:
            recompute()

    # Seniority (§ 8.3): admission depth from the creator, then member id. Smaller = more senior.
    depth: dict[str, int] = {creator: 0}
    changed = True
    while changed:
        changed = False
        for m in accepted:
            if m.entry["op"] != "admit":
                continue
            d = depth.get(m.entry["by"])
            if d is not None and d + 1 < depth.get(m.entry["member"], sys.maxsize):
                depth[m.entry["member"]] = d + 1
                changed = True

    def senior(a: str, b: str) -> bool:
        return (depth.get(a, sys.maxsize), a) < (depth.get(b, sys.maxsize), b)

    # § 8.3: void the late removals of removed members; in a mutual removal the senior side wins.
    rems = [n.cause for n in nodes.values() if n.kind == "remove" and n.cause is not None]

    def cuts(r: EntryMeta, e: EntryMeta) -> bool:
        return (
            r is not e
            and r.entry["member"] == e.entry["by"]
            and not _entry_within(e, r)
            and not (e.entry["member"] == r.entry["by"] and senior(e.entry["by"], r.entry["by"]))
        )

    valid: set[int] = set()
    void: set[int] = set()
    while True:
        undecided = [e for e in rems if id(e) not in valid and id(e) not in void]
        if not undecided:
            break
        new_valid: list[EntryMeta] = []
        new_void: list[EntryMeta] = []
        for e in undecided:
            c = [r for r in rems if id(r) not in void and cuts(r, e)]
            if not c:
                new_valid.append(e)
            elif any(id(r) in valid for r in c):
                new_void.append(e)
        if not new_valid and not new_void:
            # A ring of removals: the entry of the most senior author applies first.
            new_valid.append(
                min(
                    undecided,
                    key=lambda e: (depth.get(e.entry["by"], sys.maxsize), e.entry["by"], e.device, e.entry["seq"]),
                )
            )
        valid |= {id(e) for e in new_valid}
        void |= {id(e) for e in new_void}

    ignored: set[str] = set()
    for n in nodes.values():
        if (n.cause is not None and id(n.cause) in void) or any(p in ignored for p in n.parents):
            ignored.add(n.id)

    has_child: set[str] = set()
    for n in nodes.values():
        if n.id not in ignored:
            has_child.update(n.parents)
    superseders: dict[str, list[tuple[str, int]]] = {}
    for m in accepted:
        e = m.entry
        parents: list[str] = []
        if e["op"] == "remove" and id(m) not in void:
            parents = [e["epoch"]]
        elif e["op"] == "merge" and e["epoch"] not in ignored:
            parents = e["parents"]
        for p in parents:
            superseders.setdefault(p, []).append((m.device, e["seq"]))
    heads = sorted(i for i in nodes if i not in ignored and i not in has_child)
    return MembershipState(
        genesis=genesis,
        nodes=nodes,
        ignored=ignored,
        heads=heads,
        current=heads[0] if len(heads) == 1 else None,
        invites=[m for m in accepted if m.entry["op"] == "invite"],
        removals=[r for r in rems if id(r) not in void],
        superseders=superseders,
    )
