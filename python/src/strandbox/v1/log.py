"""Signed, hash-chained JSONL logs (log/ and membership/)."""

import json
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any

from .encoding import b64, from_b64, utf8
from .ids import genesis_prev_input
from .jcs import canonical_bytes, canonicalize
from .keys import DeviceKey
from .primitives import (
    XNONCE_LEN,
    aead_open,
    aead_seal,
    random_bytes,
    sha256_hex,
    sign_object,
    verify_object,
)

FORMAT_VERSION = 1
LOG_KEYS = {"v", "epoch", "seq", "prev", "ts", "nonce", "ct", "sig"}


def genesis_prev(kind: str, list_id: str, device_id: str) -> str:
    return sha256_hex(genesis_prev_input(kind, list_id, device_id))


def hash_line(raw: str) -> str:
    return sha256_hex(utf8(raw))


def log_aad(list_id: str, device_id: str, epoch: int, seq: int) -> bytes:
    return utf8("strandbox/v1/log-aad\n") + canonical_bytes(
        {"device": device_id, "epoch": epoch, "list_id": list_id, "seq": seq}
    )


def build_log_line(
    *,
    list_id: str,
    device: DeviceKey,
    epoch: int,
    seq: int,
    prev: str,
    ts: str,
    key: bytes,
    payload: bytes,
    nonce: bytes | None = None,
) -> str:
    """Returns the canonical text of the line (without '\\n')."""
    n = nonce if nonce is not None else random_bytes(XNONCE_LEN)
    ct = aead_seal(key, n, payload, log_aad(list_id, device.device_id, epoch, seq))
    line = sign_object(
        "log",
        {"v": 1, "epoch": epoch, "seq": seq, "prev": prev, "ts": ts, "nonce": b64(n), "ct": b64(ct)},
        device.seed,
    )
    return canonicalize(line)


def decrypt_log_line(line: dict[str, Any], key: bytes, list_id: str, device_id: str) -> bytes:
    aad = log_aad(list_id, device_id, line["epoch"], line["seq"])
    return aead_open(key, from_b64(line["nonce"]), from_b64(line["ct"]), aad)


@dataclass(frozen=True)
class ChainCursor:
    offset: int
    last_seq: int
    prev: str
    last_epoch: int


def initial_cursor(kind: str, list_id: str, device_id: str) -> ChainCursor:
    return ChainCursor(0, 0, genesis_prev(kind, list_id, device_id), 0)


@dataclass
class ValidLine:
    index: int
    raw: str
    line: dict[str, Any]
    cursor_after: ChainCursor


@dataclass
class ChainResult:
    valid: list[ValidLine]
    cursor: ChainCursor
    issue: tuple[int, str] | None = None


def is_int(x: Any, minimum: int = 0) -> bool:
    return isinstance(x, int) and not isinstance(x, bool) and minimum <= x <= 2**53 - 1


def is_hex64(x: Any) -> bool:
    return isinstance(x, str) and len(x) == 64 and all(c in "0123456789abcdef" for c in x)


def is_b64(x: Any, length: int | None = None) -> bool:
    if not isinstance(x, str):
        return False
    try:
        b = from_b64(x)
    except ValueError:
        return False
    return length is None or len(b) == length


def parse_canonical(raw: str) -> dict[str, Any]:
    o = json.loads(raw)
    if not isinstance(o, dict):
        raise ValueError("JSON object expected")
    if canonicalize(o) != raw:
        raise ValueError("non-canonical line (JCS)")
    return o


def validate_chain(
    data: bytes, start: ChainCursor, check: Callable[[dict[str, Any]], dict[str, Any]]
) -> ChainResult:
    cursor = start
    valid: list[ValidLine] = []
    if len(data) < start.offset:
        return ChainResult(valid, cursor, (0, "file truncated"))
    pos = start.offset
    index = 0
    while True:
        nl = data.find(b"\n", pos)
        if nl < 0:
            break
        index += 1
        try:
            raw = data[pos:nl].decode("utf-8")
            line = check(parse_canonical(raw))
        except Exception as e:  # noqa: BLE001 - any anomaly invalidates the rest
            return ChainResult(valid, cursor, (index, str(e)))
        if line["seq"] <= cursor.last_seq:
            return ChainResult(valid, cursor, (index, "seq not strictly increasing"))
        if line["prev"] != cursor.prev:
            return ChainResult(valid, cursor, (index, "prev mismatch"))
        if line["epoch"] < cursor.last_epoch:
            return ChainResult(valid, cursor, (index, "decreasing epoch"))
        cursor = replace(
            cursor, offset=nl + 1, last_seq=line["seq"], prev=hash_line(raw), last_epoch=line["epoch"]
        )
        valid.append(ValidLine(index, raw, line, cursor))
        pos = nl + 1
    if pos < len(data):
        return ChainResult(valid, cursor, (index + 1, "incomplete last line"))
    return ChainResult(valid, cursor)


def check_log_line(o: dict[str, Any], device_pub: bytes) -> dict[str, Any]:
    if set(o) != LOG_KEYS:
        raise ValueError("unexpected fields")
    if o["v"] != FORMAT_VERSION:
        raise ValueError("unknown line version")
    if not is_int(o["epoch"], 1) or not is_int(o["seq"], 1):
        raise ValueError("invalid epoch/seq")
    if not is_hex64(o["prev"]):
        raise ValueError("invalid prev")
    if not isinstance(o["ts"], str):
        raise ValueError("invalid ts")
    if not is_b64(o["nonce"], XNONCE_LEN) or not is_b64(o["ct"]):
        raise ValueError("invalid nonce/ct")
    if not verify_object("log", o, device_pub):
        raise ValueError("invalid signature")
    return o


def validate_log_file(data: bytes, start: ChainCursor, device_pub: bytes) -> ChainResult:
    return validate_chain(data, start, lambda o: check_log_line(o, device_pub))
