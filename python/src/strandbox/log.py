"""Format v2 logs: generic chain validation, operation lines and checkpoint lines (FORMAT.md § 9)."""

import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .encoding import b64, from_b64, utf8
from .jcs import canonical_bytes, canonicalize
from .keys import DeviceKey, genesis_prev_v2, key_id
from .primitives import XNONCE_LEN, aead_open, aead_seal, random_bytes, sha256_hex, sign_object, verify_object

FORMAT_VERSION = 2
OP_KEYS = {"v", "t", "epoch", "kid", "seq", "prev", "ts", "nonce", "ct", "sig"}
CP_KEYS = {"v", "t", "seq", "prev", "ts", "heads", "sig"}
_RE_DEVICE = re.compile(r"^d_[a-z2-7]+$")

# A head is [seq, line hash]; heads map device ids to heads.
Heads = dict[str, list]

genesis_prev = genesis_prev_v2


def hash_line(raw: str) -> str:
    return sha256_hex(utf8(raw))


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


def is_head(x: Any) -> bool:
    return isinstance(x, list) and len(x) == 2 and is_int(x[0], 0) and is_hex64(x[1])


def is_heads(x: Any) -> bool:
    return isinstance(x, dict) and all(isinstance(k, str) and _RE_DEVICE.match(k) and is_head(v) for k, v in x.items())


def within(heads: Heads, device: str, seq: int) -> bool:
    """Is line `seq` of device `device` within the view `heads`? (FORMAT.md § 8.2)"""
    h = heads.get(device)
    return seq <= (h[0] if h else 0)


def log_aad(list_id: str, device_id: str, epoch: str, kid: str, seq: int) -> bytes:
    return utf8("strandbox/v2/log-aad\n") + canonical_bytes(
        {"device": device_id, "epoch": epoch, "kid": kid, "list_id": list_id, "seq": seq}
    )


def build_op_line(
    *,
    list_id: str,
    device: DeviceKey,
    epoch: str,
    seq: int,
    prev: str,
    ts: str,
    key: bytes,
    payload: bytes,
    nonce: bytes | None = None,
) -> str:
    """Builds a signed operation line; returns its canonical text (without the newline)."""
    n = nonce if nonce is not None else random_bytes(XNONCE_LEN)
    kid = key_id(key)
    ct = aead_seal(key, n, payload, log_aad(list_id, device.device_id, epoch, kid, seq))
    line = {"v": 2, "t": "op", "epoch": epoch, "kid": kid, "seq": seq, "prev": prev, "ts": ts}
    return canonicalize(sign_object("log", {**line, "nonce": b64(n), "ct": b64(ct)}, device.seed, 2))


def build_checkpoint_line(*, device: DeviceKey, seq: int, prev: str, ts: str, heads: dict[str, Heads]) -> str:
    line = {"v": 2, "t": "cp", "seq": seq, "prev": prev, "ts": ts, "heads": heads}
    return canonicalize(sign_object("log", line, device.seed, 2))


def decrypt_op_line(line: dict[str, Any], key: bytes, list_id: str, device_id: str) -> bytes:
    aad = log_aad(list_id, device_id, line["epoch"], line["kid"], line["seq"])
    return aead_open(key, from_b64(line["nonce"]), from_b64(line["ct"]), aad)


@dataclass(frozen=True)
class ChainCursor:
    offset: int
    last_seq: int
    prev: str


def initial_cursor(kind: str, list_id: str, device_id: str) -> ChainCursor:
    return ChainCursor(0, 0, genesis_prev(kind, list_id, device_id))


@dataclass
class ValidLine:
    index: int
    raw: str
    hash: str
    line: dict[str, Any]
    end: int


@dataclass
class ChainResult:
    valid: list[ValidLine]
    cursor: ChainCursor
    issue: tuple[int, str] | None = None


def parse_canonical(raw: str) -> dict[str, Any]:
    o = json.loads(raw)
    if not isinstance(o, dict):
        raise ValueError("JSON object expected")
    if canonicalize(o) != raw:
        raise ValueError("non-canonical line (JCS)")
    return o


def validate_chain(data: bytes, start: ChainCursor, check: Callable[[dict[str, Any]], dict[str, Any]]) -> ChainResult:
    """Validates a signed JSONL chain: canonical JSON, fields, signature, strictly increasing seq, prev."""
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
        h = hash_line(raw)
        cursor = ChainCursor(nl + 1, line["seq"], h)
        valid.append(ValidLine(index, raw, h, line, nl + 1))
        pos = nl + 1
    # A trailing remainder without a newline is not read yet: neither accepted nor an anomaly (§ 9.2).
    return ChainResult(valid, cursor)


def check_log_line(o: dict[str, Any], device_pub: bytes) -> dict[str, Any]:
    if o.get("v") != FORMAT_VERSION:
        raise ValueError("unknown line version")
    if not is_int(o.get("seq"), 1):
        raise ValueError("invalid seq")
    if not is_hex64(o.get("prev")):
        raise ValueError("invalid prev")
    if not isinstance(o.get("ts"), str):
        raise ValueError("invalid ts")
    if o.get("t") == "op":
        if set(o) != OP_KEYS:
            raise ValueError("unexpected fields")
        if not isinstance(o["epoch"], str) or not isinstance(o["kid"], str):
            raise ValueError("invalid epoch/kid")
        if not is_b64(o["nonce"], XNONCE_LEN) or not is_b64(o["ct"]):
            raise ValueError("invalid nonce/ct")
    elif o.get("t") == "cp":
        if set(o) != CP_KEYS:
            raise ValueError("unexpected fields")
        h = o["heads"]
        if (
            not isinstance(h, dict)
            or set(h) != {"log", "membership"}
            or not is_heads(h["log"])
            or not is_heads(h["membership"])
        ):
            raise ValueError("invalid heads")
    else:
        raise ValueError("unknown line type")
    if not verify_object("log", o, device_pub, 2):
        raise ValueError("invalid signature")
    return o


def validate_log_file(data: bytes, start: ChainCursor, device_pub: bytes) -> ChainResult:
    return validate_chain(data, start, lambda o: check_log_line(o, device_pub))
