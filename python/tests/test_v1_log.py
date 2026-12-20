import json

from strandbox.encoding import utf8
from strandbox.jcs import canonicalize
from strandbox.keys import device_from_seed, generate_list_key
from strandbox.v1.log import (
    build_log_line,
    decrypt_log_line,
    genesis_prev,
    hash_line,
    initial_cursor,
    validate_log_file,
)

LIST = "listid"
DEV = device_from_seed(bytes([1]) * 32)
KEY = generate_list_key()


def make(n, epochs=()):
    out, prev = [], genesis_prev("log", LIST, DEV.device_id)
    for i in range(1, n + 1):
        ep = epochs[i - 1] if i - 1 < len(epochs) else 1
        raw = build_log_line(
            list_id=LIST,
            device=DEV,
            epoch=ep,
            seq=i,
            prev=prev,
            ts="2026-12-19T10:00:00Z",
            key=KEY,
            payload=f"p{i}".encode(),
        )
        out.append(raw)
        prev = hash_line(raw)
    return out


def data(lines, trailing=True):
    return utf8("\n".join(lines) + ("\n" if trailing and lines else ""))


def validate(b, pub=DEV.pub):
    return validate_log_file(b, initial_cursor("log", LIST, DEV.device_id), pub)


def test_valid_chain():
    r = validate(data(make(3)))
    assert r.issue is None and len(r.valid) == 3
    assert decrypt_log_line(r.valid[0].line, KEY, LIST, DEV.device_id) == b"p1"


def test_tampered_line_and_rest_ignored():
    lines = make(4)
    o = json.loads(lines[1])
    o["ts"] = "2030-01-01T00:00:00Z"
    lines[1] = canonicalize(o)
    r = validate(data(lines))
    assert len(r.valid) == 1 and r.issue == (2, "invalid signature")


def test_reorder_replay_truncate_epoch():
    lines = make(3)
    assert "prev" in validate(data([lines[1]])).issue[1]
    assert "seq" in validate(data([lines[0], lines[0]])).issue[1]
    assert validate(data(make(2), trailing=False)).issue[1] == "incomplete last line"
    assert validate(data(make(2, (2, 1)))).issue[1] == "decreasing epoch"
    assert validate(data(make(1)), device_from_seed(bytes([2]) * 32).pub).issue[1] == "invalid signature"


def test_non_canonical():
    o = json.loads(make(1)[0])
    assert "canonical" in validate(data([json.dumps(o)])).issue[1]


def test_incremental():
    lines = make(3)
    r1 = validate(data(lines[:2]))
    r2 = validate_log_file(data(lines), r1.cursor, DEV.pub)
    assert [v.line["seq"] for v in r2.valid] == [3]
