"""Format v2 test vectors shared by TS and Python (test-vectors/v2/)."""

import json
import shutil
from pathlib import Path

import pytest
from kvnotes import KV_APP

from strandbox.encoding import b64, from_b64
from strandbox.engine import ListEngine, Me
from strandbox.jcs import canonicalize
from strandbox.keys import (
    device_from_seed,
    genesis_epoch_id,
    h2,
    identity_from_secrets,
    key_id,
    merge_epoch_id,
    rotate_epoch_id,
    unwrap_epoch_key,
)
from strandbox.log import (
    build_checkpoint_line,
    build_op_line,
    genesis_prev,
    hash_line,
    initial_cursor,
    validate_log_file,
)
from strandbox.members import UnsupportedAppError, build_manifest, decrypt_list_name, parse_manifest, verify_manifest
from strandbox.membership import build_membership_entry
from strandbox.storage import LocalDirAdapter
from strandbox.ydoc import AppSpec
from strandbox_tasks import doc as ops

VEC = Path(__file__).resolve().parents[2] / "test-vectors" / "v2"
P = json.loads((VEC / "primitives.json").read_text())
H = bytes.fromhex
APPS = {"tasks": ops.TASKS_APP, "kvnotes": KV_APP}
L = P["list_id"]
IDENT = identity_from_secrets(P["identity"]["age_identity"], H(P["identity"]["ed_seed_hex"]))
DEV = device_from_seed(H(P["identity"]["device_seed_hex"]))


def test_hashes_and_ids():
    for c in P["h2"]:
        assert h2(c["tag"], c["obj"]).hex() == c["hex"]
    for c in P["key_id"]:
        assert key_id(H(c["key_hex"])) == c["key_id"]
    e = P["epoch_ids"]
    assert genesis_epoch_id(L) == e["genesis"]
    assert rotate_epoch_id(L, e["rotate"]["parent"], e["rotate"]["entry"]) == e["rotate"]["id"]
    assert merge_epoch_id(L, list(reversed(e["merge"]["parents"]))) == e["merge"]["id"]
    g = P["genesis_prev"]
    assert (
        genesis_prev("log", L, g["device_id"]) == g["log"]
        and genesis_prev("membership", L, g["device_id"]) == g["membership"]
    )
    assert IDENT.member_id == P["identity"]["member_id"] and DEV.device_id == P["identity"]["device_id"]


def test_log_lines_byte_identical():
    c = P["op_line"]
    op = build_op_line(
        list_id=L, device=DEV, epoch=c["epoch"], seq=c["seq"], prev=c["prev"], ts=c["ts"], key=H(c["key_hex"]),
        payload=from_b64(c["payload_b64"]), nonce=H(c["nonce_hex"]),
    )  # fmt: skip
    assert op == c["raw"]
    k = P["checkpoint_line"]
    cp = build_checkpoint_line(device=DEV, seq=k["seq"], prev=k["prev"], ts=k["ts"], heads=k["heads"])
    assert cp == k["raw"] and k["prev"] == hash_line(op)
    r = validate_log_file((op + "\n" + cp + "\n").encode(), initial_cursor("log", L, DEV.device_id), DEV.pub)
    assert r.issue is None and [v.line["t"] for v in r.valid] == ["op", "cp"]


def test_membership_entries_byte_identical():
    last = None
    for c in P["membership_entry"]:
        e = build_membership_entry(IDENT, seq=c["seq"], prev=c["prev"], ts=c["ts"], epoch=c["epoch"], op=c["op"], v=2)
        assert canonicalize(e) == c["raw"]
        if c["op"]["op"] == "rotate":
            last = rotate_epoch_id(L, c["epoch"], hash_line(c["raw"]))
    assert last == P["rotate_epoch"]
    assert sorted({c["op"]["op"] for c in P["membership_entry"]}) == [
        "admit",
        "invite",
        "leave",
        "merge",
        "remove",
        "rotate",
        "transfer",
    ]


def test_manifest_and_key_envelope():
    m = P["manifest"]
    built = build_manifest(
        IDENT, L, m["created"], m["name"], H(m["key_hex"]), m["app"]["id"], m["app"]["schema"], H(m["nonce_hex"]), 2
    )
    assert canonicalize(built) == m["raw"]
    parsed = parse_manifest(json.loads(m["raw"]))
    assert verify_manifest(parsed, IDENT.ed_pub) and decrypt_list_name(parsed, H(m["key_hex"])) == m["name"]
    assert not verify_manifest({**parsed, "app": {"id": "kvnotes", "schema": 1}}, IDENT.ed_pub)
    k = P["key_envelope"]
    key, by = unwrap_epoch_key(IDENT, from_b64(k["age_b64"]), L, k["epoch"], k["kid"], lambda _m: IDENT.ed_pub)
    assert key.hex() == k["key_hex"] and by == IDENT.member_id
    with pytest.raises(ValueError):
        unwrap_epoch_key(IDENT, from_b64(k["age_b64"]), L, k["epoch"], "k_aaaaaaaaaaaaaaaa", lambda _m: IDENT.ed_pub)


def read_list(name: str, reader: str, tmp_path: Path, app=None) -> ListEngine:
    secrets = json.loads((VEC / "lists" / f"{name}.secrets.json").read_text())
    s = secrets["members"][reader]
    dst = tmp_path / name
    shutil.copytree(VEC / "lists" / name, dst)  # read from a copy: the vectors stay frozen
    me = Me(
        identity_from_secrets(s["age_identity"], from_b64(s["ed25519_seed"])),
        device_from_seed(from_b64(s["device_seed"])),
    )
    adapter = LocalDirAdapter(secrets["provider"], s["accountId"], s["email"])
    e = ListEngine.open(adapter, adapter.folder(dst), me, app or APPS[secrets["app"]["id"]])
    assert e.list_id == secrets["list_id"]
    return e


def snapshot(d: Path) -> dict[str, bytes]:
    return {p.relative_to(d).as_posix(): p.read_bytes() for p in d.rglob("*") if p.is_file() and ".meta" not in p.parts}


@pytest.mark.parametrize("name", ["ts-written", "py-written", "tampered", "kv-ts-written", "kv-py-written"])
@pytest.mark.parametrize("reader", ["alice", "bob"])
def test_read_frozen_lists(name, reader, tmp_path):
    e = read_list(name, reader, tmp_path)
    r = e.sync()
    expected = json.loads((VEC / "lists" / f"{name}.expected.json").read_text())
    assert [i.as_dict() for i in r.issues] == [dict(sorted(i.items())) for i in expected["issues"]]
    assert (r.epoch, r.heads, r.owner, r.active) == (
        expected["epoch"],
        expected["heads"],
        expected["owner"],
        expected["active"],
    )
    assert e.state_json() == canonicalize(expected["state"])
    assert snapshot(tmp_path / name) == snapshot(VEC / "lists" / name)  # reading writes nothing


def test_frozen_lists_show_the_v2_cases():
    for name in ("ts-written", "py-written"):
        expected = json.loads((VEC / "lists" / f"{name}.expected.json").read_text())
        secrets = json.loads((VEC / "lists" / f"{name}.secrets.json").read_text())["members"]
        assert sorted(i["reason"] for i in expected["issues"]) == ["beyond rotation cutoff", "not signed by the owner"]
        # Alice created the list and transferred it to Bob; Carol was removed, Dave left
        assert expected["owner"] == secrets["bob"]["member_id"]
        assert expected["active"] == sorted(secrets[n]["member_id"] for n in ("alice", "bob"))
        assert expected["heads"] == [expected["epoch"]]
        keys = VEC / "lists" / name / "keys" / expected["epoch"]
        assert len(list(keys.iterdir())) == 2  # two devices merged concurrently: two candidate keys
        titles = [t["title"] for t in expected["state"]["tasks"].values()]
        assert (
            "from carol, after her removal (no rotation)" in titles and "from carol, after the rotation" not in titles
        )


def test_unknown_app_or_schema_refused_before_any_write(tmp_path):
    with pytest.raises(UnsupportedAppError, match="unknown application"):
        read_list("kv-ts-written", "alice", tmp_path, ops.TASKS_APP)
    assert snapshot(tmp_path / "kv-ts-written") == snapshot(VEC / "lists" / "kv-ts-written")
    with pytest.raises(UnsupportedAppError, match="unsupported schema"):
        read_list("ts-written", "bob", tmp_path, AppSpec("tasks", 2, {"tasks": "map"}))
    assert b64(b"") == ""
