"""Frozen format v1 vectors (test-vectors/v1/), read with the read-only v1 reader."""

import json
import shutil
from pathlib import Path

import pyrage
import pytest
from kvnotes import KV_APP

from strandbox.encoding import b64, from_b64, utf8
from strandbox.engine import ListEngine as V2Engine
from strandbox.engine import Me
from strandbox.ids import member_id_from_pub, ulid
from strandbox.jcs import canonicalize
from strandbox.keys import (
    PRF_SALT,
    add_prf_wrap,
    device_from_seed,
    fingerprint,
    identity_from_bundle,
    identity_from_secrets,
    kek_from_prf,
    kek_from_recovery,
    open_identity_with_prf,
    open_identity_with_recovery,
    recovery_key_from_phrase,
    recovery_key_to_phrase,
    remove_wrap,
    unseal_identity_with_recovery,
)
from strandbox.members import UnsupportedAppError
from strandbox.primitives import aead_open, aead_seal, sign_object
from strandbox.storage import LocalDirAdapter
from strandbox.v1.engine import ListEngine
from strandbox.v1.log import build_log_line, genesis_prev, initial_cursor, validate_log_file
from strandbox.v1.members import build_member_doc, decrypt_list_name, parse_manifest, verify_manifest
from strandbox.v1.membership import build_membership_entry
from strandbox.ydoc import AppSpec
from strandbox_tasks import doc as ops

VEC = Path(__file__).resolve().parents[2] / "test-vectors" / "v1"
P = json.loads((VEC / "primitives.json").read_text())
H = bytes.fromhex


def test_jcs_identical_bytes():
    for c in P["jcs"]:
        assert canonicalize(c["input"]) == c["output"]


def test_kdf_and_recovery():
    assert PRF_SALT.hex() == P["prf_salt_hex"]
    for c in P["kek_from_prf"]:
        assert kek_from_prf(H(c["prf_hex"])).hex() == c["kek_hex"]
    for c in P["kek_from_recovery"]:
        assert kek_from_recovery(H(c["recovery_hex"])).hex() == c["kek_hex"]
    for c in P["recovery_phrase"]:
        assert recovery_key_to_phrase(H(c["entropy_hex"])) == c["phrase"]
        assert recovery_key_from_phrase(c["phrase"]).hex() == c["entropy_hex"]


def test_ids_ulid_aead_signature_fingerprint():
    for c in P["ids"]:
        d = device_from_seed(H(c["seed_hex"]))
        assert b64(d.pub) == c["ed25519_pub_b64"]
        assert member_id_from_pub(d.pub) == c["member_id"] and d.device_id == c["device_id"]
    for c in P["ulid"]:
        assert ulid(c["now_ms"], H(c["rnd_hex"])) == c["ulid"]
    for c in P["aead"]:
        ct = aead_seal(H(c["key_hex"]), H(c["nonce_hex"]), utf8(c["pt_utf8"]), utf8(c["aad_utf8"]))
        assert b64(ct) == c["ct_b64"]
        assert aead_open(H(c["key_hex"]), H(c["nonce_hex"]), ct, utf8(c["aad_utf8"])).decode() == c["pt_utf8"]
    for c in P["signature"]:
        assert sign_object(c["kind"], c["object"], H(c["seed_hex"]))["sig"] == c["sig"]
    for c in P["fingerprint"]:
        assert fingerprint(from_b64(c["ed25519_pub_b64"]), c["age_recipient"]) == c["words"]
    g = P["genesis_prev"]
    assert genesis_prev("log", g["list_id"], g["device_id"]) == g["log"]
    assert genesis_prev("membership", g["list_id"], g["device_id"]) == g["membership"]


def test_log_lines_byte_identical():
    raws = []
    for c in P["log_line"]:
        dev = device_from_seed(H(c["device_seed_hex"]))
        raw = build_log_line(
            list_id=c["list_id"],
            device=dev,
            epoch=c["epoch"],
            seq=c["seq"],
            prev=c["prev"],
            ts=c["ts"],
            key=H(c["key_hex"]),
            payload=from_b64(c["payload_b64"]),
            nonce=H(c["nonce_hex"]),
        )
        assert raw == c["raw"]
        raws.append(raw)
    dev = device_from_seed(H(P["log_line"][0]["device_seed_hex"]))
    r = validate_log_file(
        utf8("\n".join(raws) + "\n"),
        initial_cursor("log", P["log_line"][0]["list_id"], dev.device_id),
        dev.pub,
    )
    assert r.issue is None and len(r.valid) == 2


def test_membership_and_member_doc_byte_identical():
    for c in P["membership_entry"]:
        ident = identity_from_secrets(c["age_identity"], H(c["ed_seed_hex"]))
        e = build_membership_entry(ident, seq=c["seq"], prev=c["prev"], ts=c["ts"], epoch=c["epoch"], op=c["op"])
        assert canonicalize(e) == c["raw"]
    m = P["member_doc"]
    ident = identity_from_secrets(m["age_identity"], H(m["ed_seed_hex"]))
    assert ident.member_id == m["member_id"]
    assert canonicalize(build_member_doc(ident, m["accounts"], m["devices"])) == m["raw"]


def test_identity_enc_written_by_ts():
    v = P["identity_enc"]
    b1 = open_identity_with_recovery(v["file"], H(v["recovery_hex"]))
    b2 = open_identity_with_prf(v["file"], v["prf"]["credential_id"], H(v["prf"]["prf_hex"]))
    assert identity_from_bundle(b1).member_id == identity_from_bundle(b2).member_id == v["member_id"]


def test_identity_enc_vector_with_a_passkey_added_later():
    v = P["identity_enc"]
    _, dek = unseal_identity_with_recovery(v["file"], H(v["recovery_hex"]))
    more = add_prf_wrap(v["file"], dek, "added-later", bytes([0x5A]) * 32)
    assert more["ct"] == v["file"]["ct"]
    for b in (
        open_identity_with_prf(more, "added-later", bytes([0x5A]) * 32),
        open_identity_with_prf(more, v["prf"]["credential_id"], H(v["prf"]["prf_hex"])),
        open_identity_with_recovery(remove_wrap(more, v["prf"]["credential_id"]), H(v["recovery_hex"])),
    ):
        assert identity_from_bundle(b).member_id == v["member_id"]


def test_age_written_by_ts():
    a = P["age_ts_to_py"]
    ident = pyrage.x25519.Identity.from_str(a["identity"])
    assert str(ident.to_public()) == a["recipient"]
    assert pyrage.decrypt(from_b64(a["ciphertext_b64"]), [ident]) == from_b64(a["plaintext_b64"])


APPS = {"tasks": ops.TASKS_APP, "kvnotes": KV_APP}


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


@pytest.mark.parametrize("name", ["ts-written", "py-written", "kv-ts-written", "kv-py-written"])
@pytest.mark.parametrize("reader", ["alice", "bob"])
def test_read_frozen_lists(name, reader, tmp_path):
    e = read_list(name, reader, tmp_path)
    r = e.sync()
    assert r.issues == []
    assert r.epoch == (1 if name.startswith("kv-") else 2) and len(r.active) == 2
    assert e.state_json() == (VEC / "lists" / f"{name}.expected-state.json").read_text().strip()


def test_read_tampered_list(tmp_path):
    e = read_list("tampered", "alice", tmp_path)
    expected = json.loads((VEC / "lists" / "tampered.expected-issues.json").read_text())
    assert [{"path": i.path, "line": i.line, "reason": i.reason} for i in e.sync().issues] == expected
    assert e.state_json() == (VEC / "lists" / "tampered.expected-state.json").read_text().strip()


def test_unknown_app_refused_before_any_write(tmp_path):
    with pytest.raises(UnsupportedAppError, match="unknown application"):
        read_list("kv-ts-written", "alice", tmp_path, ops.TASKS_APP)
    assert sorted(p.name for p in (tmp_path / "kv-ts-written" / "members").iterdir()) == sorted(
        p.name for p in (VEC / "lists" / "kv-ts-written" / "members").iterdir()
    )
    with pytest.raises(UnsupportedAppError, match="unknown application"):
        read_list("py-written", "alice", tmp_path, KV_APP)


def test_unknown_schema_refused(tmp_path):
    with pytest.raises(UnsupportedAppError, match="unsupported schema"):
        read_list("ts-written", "bob", tmp_path, AppSpec("tasks", 2, {"tasks": "map"}))


def test_manifest_vector_app_is_signed():
    v = P["manifest"]
    m = parse_manifest(json.loads(v["raw"]))
    pub = from_b64(v["ed25519_pub_b64"])
    assert m["app"] == {"id": "tasks", "schema": 1}
    assert verify_manifest(m, pub)
    assert decrypt_list_name(m, H(v["key_hex"])) == v["name"]
    assert not verify_manifest({**m, "app": {"id": "kvnotes", "schema": 1}}, pub)
    assert not verify_manifest({**m, "app": {"id": "tasks", "schema": 2}}, pub)


def test_v1_reader_never_writes_and_v2_engine_refuses_v1(tmp_path):
    e = read_list("ts-written", "alice", tmp_path)
    for write in (lambda: e.transact(lambda d: None), lambda: e.invite("x@example.com"), lambda: e.remove("x")):
        with pytest.raises(PermissionError, match="read-only"):
            write()
    with pytest.raises(ValueError, match="read-only, open it with the v1 reader"):
        V2Engine.open(e.adapter, e.folder, e.me, ops.TASKS_APP)
