"""Identifiers: member-id, device-id, list_id, ntfy topic, ULID."""

import time

from .encoding import b32, utf8
from .primitives import random_bytes, sha256

CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def member_id_from_pub(ed_pub: bytes) -> str:
    return b32(sha256(ed_pub)[:15])


def device_id_from_pub(dev_pub: bytes) -> str:
    return "d_" + b32(sha256(dev_pub)[:10])


def new_list_id() -> str:
    return b32(random_bytes(16))


def list_code(list_id: str) -> str:
    """The list code (same as `listCode` in TypeScript): the first 8 characters of the list id, which is in clear in
    list.json, e.g. "ABCD-EFGH". A short, stable, non-secret label naming the list's folder where folder names are
    visible to others (Google Drive: "Strandbox · ABCD-EFGH"). A label, not an identifier."""
    c = list_id[:8].upper()
    return f"{c[:4]}-{c[4:]}" if len(c) > 4 else c


def new_ntfy_topic() -> str:
    return b32(random_bytes(16))


def ulid(now_ms: int | None = None, rnd: bytes | None = None) -> str:
    t = int(time.time() * 1000) if now_ms is None else now_ms
    r = int.from_bytes(rnd if rnd is not None else random_bytes(10), "big")
    time_part = "".join(CROCKFORD[(t >> (5 * (9 - i))) & 31] for i in range(10))
    rand_part = "".join(CROCKFORD[(r >> (5 * (15 - i))) & 31] for i in range(16))
    return time_part + rand_part


def genesis_prev_input(kind: str, list_id: str, device_id: str) -> bytes:
    return utf8(f"strandbox/v1/{kind}\n{list_id}\n{device_id}")
