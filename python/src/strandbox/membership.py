"""Format v2/v3 membership: entries, owner role, content-addressed epochs, deterministic state (FORMAT.md § 8).

Mirrors packages/core/src/membership.ts.
"""

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .keys import MemberIdentity, genesis_epoch_id, merge_epoch_id, rotate_epoch_id
from .log import ChainCursor, ChainResult, is_b64, is_heads, is_hex64, is_int, validate_chain, within
from .primitives import sign_object, verify_object
from .v3 import email_digest

BASE = {"v", "seq", "prev", "ts", "epoch", "by", "op", "sig"}
EXTRA = {
    "invite": {"provider", "email"},
    "invite3": {"provider", "email_h"},
    "upgrade": {"gen"},
    "admit": {"member"},
    "leave": {"seen"},
    "remove": {"gen", "member", "seen"},
    "rotate": {"gen", "cutoff"},
    "transfer": {"gen", "member", "seen"},
    "merge": {"parents"},
}
# Issue reasons for entries that are chain-valid but have no effect (identical in TypeScript and Python).
NOT_OWNER = "not signed by the owner"
OWNER_CANNOT_LEAVE = "the owner cannot leave"
_RE_EPOCH = re.compile(r"^e_[a-z2-7]{32}$")
_RE_MEMBER = re.compile(r"^[a-z2-7]+$")

AuthorResolver = Callable[[str], tuple[bytes, set[str]] | None]


def invite_digest(list_id: str, i: dict[str, Any]) -> str:
    """The digest an invite stands for: its `email_h` (v3) or the digest of its `email` (v2)."""
    return i["email_h"] if "email_h" in i else email_digest(list_id, i["email"])


def build_membership_entry(
    ident: MemberIdentity, *, seq: int, prev: str, ts: str, epoch: str, op: dict[str, Any], v: int = 3
) -> dict[str, Any]:
    """`v` defaults to 3; v2 entries (with `email` in clear) are written only in v2 mode."""
    entry = {"v": v, "seq": seq, "prev": prev, "ts": ts, "epoch": epoch, "by": ident.member_id, **op}
    return sign_object("membership", entry, ident.ed_seed, 2)


def _is_epoch_id(x: Any) -> bool:
    return isinstance(x, str) and bool(_RE_EPOCH.match(x))


def _is_cutoff(x: Any) -> bool:
    return isinstance(x, dict) and all(isinstance(k, str) and _RE_MEMBER.match(k) and is_heads(v) for k, v in x.items())


def check_membership_entry(
    o: dict[str, Any], device_id: str, resolve: AuthorResolver, versions: tuple[int, ...] = (2, 3)
) -> dict[str, Any]:
    """`versions`: the entry versions the list allows ((3,) if created in v3, (2, 3) if created in v2)."""
    op = o.get("op")
    if not isinstance(op, str) or op not in EXTRA or op == "invite3":
        raise ValueError("unknown op")
    extra = EXTRA["invite3" if op == "invite" and o.get("v") == 3 else op]
    if set(o) != BASE | extra:
        raise ValueError("unexpected fields")
    v = o["v"]
    if isinstance(v, bool) or v not in versions or (op == "upgrade" and v != 3):
        raise ValueError("unknown entry version")
    if (
        not is_int(o["seq"], 1)
        or not _is_epoch_id(o["epoch"])
        or not is_hex64(o["prev"])
        or not isinstance(o["ts"], str)
        or not isinstance(o["by"], str)
    ):
        raise ValueError("invalid fields")
    if o["op"] == "invite" and not (
        isinstance(o["provider"], str) and (is_b64(o["email_h"], 32) if v == 3 else isinstance(o["email"], str))
    ):
        raise ValueError("invalid invite")
    if "member" in o and not isinstance(o["member"], str):
        raise ValueError("invalid member")
    if "gen" in o and not is_int(o["gen"], 0):
        raise ValueError("invalid gen")
    if "seen" in o and not is_heads(o["seen"]):
        raise ValueError("invalid seen")
    if o["op"] == "rotate" and not _is_cutoff(o["cutoff"]):
        raise ValueError("invalid cutoff")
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


def validate_membership_file(
    data: bytes, start: ChainCursor, device_id: str, resolve: AuthorResolver, versions: tuple[int, ...] = (2, 3)
) -> ChainResult:
    return validate_chain(data, start, lambda o: check_membership_entry(o, device_id, resolve, versions))


@dataclass(eq=False)
class EntryMeta:
    """A chain-valid entry with where it comes from."""

    entry: dict[str, Any]
    device: str
    hash: str


@dataclass(eq=False)
class EpochNode:
    id: str
    kind: str  # "genesis" | "rotate" | "merge"
    parents: list[str]
    excluded: set[str] = field(default_factory=set)


@dataclass
class MembershipState:
    genesis: str
    nodes: dict[str, EpochNode]
    heads: list[str]
    current: str | None
    owners: list[str]
    owner: str
    admitted: set[str]
    gone: set[str]
    members: set[str]
    invites: list[dict[str, Any]]
    rotations: list[dict[str, Any]]
    rejected: list[tuple[EntryMeta, str]]
    upgraded: bool = False  # a valid `upgrade` entry exists (FORMAT.md § 8.7)


def _is_within(e: EntryMeta, x: EntryMeta) -> bool:
    """Is `e` within `x` (an entry of the same member carrying `seen`)? FORMAT.md § 8.1."""
    if e.device == x.device:
        return e.entry["seq"] < x.entry["seq"]
    return within(x.entry["seen"], e.device, e.entry["seq"])


def compute_membership(list_id: str, creator: str, metas: list[EntryMeta]) -> MembershipState:
    """Deterministic membership state: a pure function of the set of chain-valid entries (§ 8.2, § 8.4)."""

    def of(op: str) -> list[EntryMeta]:
        return [m for m in metas if m.entry["op"] == op]

    admits, removes = of("admit"), of("remove")
    transfers = sorted(of("transfer"), key=lambda m: m.hash)

    # admitted by someone, ignoring limits (used only to validate a transfer target)
    loose = {creator}
    changed = True
    while changed:
        changed = False
        for a in admits:
            if a.entry["by"] in loose and a.entry["member"] not in loose:
                loose.add(a.entry["member"])
                changed = True

    # owners and the transfer that ends each generation
    owners = [creator]
    ends: list[EntryMeta] = []

    def owner_ok(m: EntryMeta, up_to: int | None = None) -> bool:
        g = m.entry["gen"]
        limit = len(ends) if up_to is None else up_to
        if g > limit or g >= len(owners) or owners[g] != m.entry["by"]:
            return False
        if g >= len(ends):
            return True
        t = ends[g]
        return t is m or _is_within(m, t)

    g = 0
    while True:

        def removed_before(t: EntryMeta, g: int = g) -> set[str]:
            out = set()
            for r in removes:
                e = r.entry
                if e["member"] == e["by"]:
                    continue
                if (e["gen"] < g and owner_ok(r, g - 1)) or (
                    e["gen"] == g and e["by"] == owners[g] and _is_within(r, t)
                ):
                    out.add(e["member"])
            return out

        t = next(
            (
                c
                for c in transfers
                if c.entry["gen"] == g
                and c.entry["by"] == owners[g]
                and c.entry["member"] != c.entry["by"]
                and c.entry["member"] in loose
                and c.entry["member"] not in removed_before(c)
            ),
            None,
        )
        if t is None:
            break
        ends.append(t)
        owners.append(t.entry["member"])
        g += 1
    owner = owners[-1]

    rejected: list[tuple[EntryMeta, str]] = []
    valid_removes = [r for r in removes if owner_ok(r) and r.entry["member"] != r.entry["by"]]
    upgrades = of("upgrade")
    for m in [*removes, *of("rotate"), *transfers, *upgrades]:
        if not owner_ok(m) or (m.entry["op"] == "remove" and m.entry["member"] == m.entry["by"]):
            rejected.append((m, NOT_OWNER))
    leaves = []
    for lv in of("leave"):
        if lv.entry["by"] == owner:
            rejected.append((lv, OWNER_CANNOT_LEAVE))
        else:
            leaves.append(lv)

    # limits: entries of a gone member count only if within a removal / leave of that member
    limiters: dict[str, list[EntryMeta]] = {}
    for r in valid_removes:
        limiters.setdefault(r.entry["member"], []).append(r)
    for lv in leaves:
        limiters.setdefault(lv.entry["by"], []).append(lv)

    def counts(m: EntryMeta) -> bool:
        ls = limiters.get(m.entry["by"])
        return ls is None or any(x is not m and _is_within(m, x) for x in ls)

    admitted = set(owners)  # an owner was chosen by its predecessor: it counts as admitted
    changed = True
    while changed:
        changed = False
        for a in admits:
            if a.entry["by"] in admitted and a.entry["member"] not in admitted and counts(a):
                admitted.add(a.entry["member"])
                changed = True
    gone = {m for m in limiters if m in admitted}
    members = admitted - gone

    # epochs
    genesis = genesis_epoch_id(list_id)
    nodes: dict[str, EpochNode] = {genesis: EpochNode(genesis, "genesis", [])}
    rotations = [r for r in of("rotate") if owner_ok(r)]
    merges = [
        m
        for m in of("merge")
        if m.entry["by"] in admitted and counts(m) and merge_epoch_id(list_id, m.entry["parents"]) == m.entry["epoch"]
    ]
    changed = True
    while changed:
        changed = False
        for r in rotations:
            nid = rotate_epoch_id(list_id, r.entry["epoch"], r.hash)
            p = nodes.get(r.entry["epoch"])
            if p is None or nid in nodes:
                continue
            nodes[nid] = EpochNode(nid, "rotate", [p.id], p.excluded | set(r.entry["cutoff"]))
            changed = True
        for m in merges:
            ps = [nodes.get(x) for x in m.entry["parents"]]
            if m.entry["epoch"] in nodes or any(p is None for p in ps):
                continue
            excluded: set[str] = set()
            for p in ps:
                excluded |= p.excluded  # type: ignore[union-attr]
            nodes[m.entry["epoch"]] = EpochNode(m.entry["epoch"], "merge", list(m.entry["parents"]), excluded)
            changed = True
    has_child = {p for n in nodes.values() for p in n.parents}
    heads = sorted(i for i in nodes if i not in has_child)

    def order(m: EntryMeta) -> tuple[str, int]:
        return (m.device, m.entry["seq"])

    return MembershipState(
        genesis=genesis,
        nodes=nodes,
        heads=heads,
        current=heads[0] if len(heads) == 1 else None,
        owners=owners,
        owner=owner,
        admitted=admitted,
        gone=gone,
        members=members,
        invites=[i.entry for i in sorted((i for i in of("invite") if i.entry["by"] in members), key=order)],
        rotations=[r.entry for r in sorted(rotations, key=order)],
        rejected=sorted(rejected, key=lambda x: order(x[0])),
        upgraded=any(owner_ok(u) for u in upgrades),
    )
