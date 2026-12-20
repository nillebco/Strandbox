import json

from strandbox.encoding import utf8
from strandbox.jcs import canonicalize
from strandbox.keys import device_from_seed, generate_list_key, key_id
from strandbox.log import (
    build_checkpoint_line,
    build_op_line,
    decrypt_op_line,
    genesis_prev,
    hash_line,
    initial_cursor,
    validate_log_file,
)

LIST = "listid"
EPOCH = "e_" + "a" * 32
DEV = device_from_seed(bytes([1]) * 32)
KEY = generate_list_key()
TS = "2026-12-19T10:00:00Z"


def make(n):
    out, prev = [], genesis_prev("log", LIST, DEV.device_id)
    for i in range(1, n + 1):
        if i == 2:
            heads = {"log": {DEV.device_id: [1, prev]}, "membership": {}}
            raw = build_checkpoint_line(device=DEV, seq=i, prev=prev, ts=TS, heads=heads)
        else:
            raw = build_op_line(
                list_id=LIST, device=DEV, epoch=EPOCH, seq=i, prev=prev, ts=TS, key=KEY, payload=f"p{i}".encode()
            )
        out.append(raw)
        prev = hash_line(raw)
    return out


def data(lines, trailing=True):
    return utf8("\n".join(lines) + ("\n" if trailing and lines else ""))


def validate(b, pub=DEV.pub):
    return validate_log_file(b, initial_cursor("log", LIST, DEV.device_id), pub)


def test_chain_of_operation_and_checkpoint_lines():
    r = validate(data(make(3)))
    assert r.issue is None and [v.line["t"] for v in r.valid] == ["op", "cp", "op"]
    first = r.valid[0].line
    assert first["kid"] == key_id(KEY)
    assert decrypt_op_line(first, KEY, LIST, DEV.device_id) == b"p1"
    for bad in ({**first, "kid": "k_other"}, {**first, "epoch": "e_" + "b" * 32}):
        try:
            decrypt_op_line(bad, KEY, LIST, DEV.device_id)
            raise AssertionError("AAD must bind kid and epoch")
        except AssertionError:
            raise
        except Exception:  # noqa: BLE001
            pass


def test_tampered_line_and_rest_ignored():
    lines = make(4)
    o = json.loads(lines[1])
    o["heads"]["membership"] = {"d_aaaa": [9, "0" * 64]}
    lines[1] = canonicalize(o)
    r = validate(data(lines))
    assert len(r.valid) == 1 and r.issue == (2, "invalid signature")


def test_reorder_replay_incomplete_wrong_key_v1_line():
    lines = make(3)
    assert validate(data([lines[1]])).issue[1] == "prev mismatch"
    assert validate(data([lines[0], lines[0]])).issue[1] == "seq not strictly increasing"
    partial = validate(data(lines, trailing=False))  # a trailing partial line waits: not an issue
    assert partial.issue is None and len(partial.valid) == 2
    assert validate(data(lines), device_from_seed(bytes([2]) * 32).pub).issue[1] == "invalid signature"
    assert validate(b'{"v":1}\n').issue[1] == "unknown line version"
