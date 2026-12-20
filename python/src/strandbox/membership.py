"""membership/<device>.jsonl log and membership state computation (identical to the TypeScript side)."""

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .keys import MemberIdentity
from .log import FORMAT_VERSION, ChainCursor, ChainResult, is_hex64, is_int, validate_chain
from .primitives import sign_object, verify_object

BASE = {"v", "seq", "prev", "ts", "epoch", "by", "op", "sig"}
EXTRA = {"invite": {"provider", "email"}, "admit": {"member"}, "remove": {"member", "new_epoch"}}

AuthorResolver = Callable[[str], tuple[bytes, set[str]] | None]


def build_membership_entry(
    ident: MemberIdentity, *, seq: int, prev: str, ts: str, epoch: int, op: dict[str, Any]
) -> dict[str, Any]:
    return sign_object(
        "membership",
        {"v": 1, "seq": seq, "prev": prev, "ts": ts, "epoch": epoch, "by": ident.member_id, **op},
        ident.ed_seed,
    )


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
        or not is_int(o["epoch"], 1)
        or not is_hex64(o["prev"])
        or not isinstance(o["ts"], str)
        or not isinstance(o["by"], str)
    ):
        raise ValueError("invalid fields")
    if o["op"] == "invite" and not (isinstance(o["provider"], str) and isinstance(o["email"], str)):
        raise ValueError("invalid invite")
    if o["op"] in ("admit", "remove") and not isinstance(o["member"], str):
        raise ValueError("invalid member")
    if o["op"] == "remove" and not (is_int(o["new_epoch"], 2) and o["new_epoch"] > o["epoch"]):
        raise ValueError("invalid new_epoch")
    author = resolve(o["by"])
    if author is None:
        raise ValueError("unknown author")
    pub, devices = author
    if device_id not in devices:
        raise ValueError("device not listed for the author")
    if not verify_object("membership", o, pub):
        raise ValueError("invalid signature")
    return o


def validate_membership_file(
    data: bytes, start: ChainCursor, device_id: str, resolve: AuthorResolver
) -> ChainResult:
    return validate_chain(data, start, lambda o: check_membership_entry(o, device_id, resolve))


@dataclass
class MembershipState:
    admitted: set[str]
    removed_at: dict[str, int]
    active: set[str]
    current_epoch: int
    invites: list[dict[str, Any]] = field(default_factory=list)


def compute_membership(creator: str, entries: list[dict[str, Any]]) -> MembershipState:
    removed_at: dict[str, int] = {}
    admitted: set[str] = {creator}

    def ok(e: dict[str, Any], adm: set[str], rem: dict[str, int]) -> bool:
        if e["by"] not in adm:
            return False
        r = rem.get(e["by"])
        return r is None or e["epoch"] < r

    for _ in range(64):
        adm = {creator}
        grew = True
        while grew:
            grew = False
            for e in entries:
                if e["op"] == "admit" and e["member"] not in adm and ok(e, adm, removed_at):
                    adm.add(e["member"])
                    grew = True
        rem: dict[str, int] = {}
        for e in entries:
            if e["op"] == "remove" and ok(e, adm, removed_at):
                m = e["member"]
                rem[m] = min(rem.get(m, e["new_epoch"]), e["new_epoch"])
        same = adm == admitted and rem == removed_at
        admitted, removed_at = adm, rem
        if same:
            break
    valid = [e for e in entries if ok(e, admitted, removed_at)]
    epoch = max([1] + [e["new_epoch"] for e in valid if e["op"] == "remove"])
    return MembershipState(
        admitted=admitted,
        removed_at=removed_at,
        active={m for m in admitted if m not in removed_at},
        current_epoch=epoch,
        invites=[e for e in valid if e["op"] == "invite"],
    )
