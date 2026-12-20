"""Format v3 test vectors shared by TS and Python (test-vectors/v3/). Mirrors simulation/test/vectors-v3.test.ts."""

import json
import re
import shutil
from pathlib import Path

import pytest
from kvnotes import KV_APP

from strandbox.encoding import from_b64
from strandbox.engine import ListEngine, Me
from strandbox.jcs import canonicalize
from strandbox.keys import device_from_seed, identity_from_secrets, rotate_epoch_id
from strandbox.log import hash_line
from strandbox.members import build_manifest, build_member_doc, parse_manifest, validate_member_doc, verify_manifest
from strandbox.membership import build_membership_entry
from strandbox.storage import LocalDirAdapter
from strandbox.v3 import archive_id, email_digest, open_archive, seal_archive
from strandbox_tasks import doc as ops

VEC = Path(__file__).resolve().parents[2] / "test-vectors" / "v3"
P = json.loads((VEC / "primitives.json").read_text())
H = bytes.fromhex
APPS = {"tasks": ops.TASKS_APP, "kvnotes": KV_APP}
L = P["list_id"]
IDENT = identity_from_secrets(P["identity"]["age_identity"], H(P["identity"]["ed_seed_hex"]))
EMAIL = re.compile(rb"[a-z0-9._-]+@example\.com", re.IGNORECASE)
LISTS = ["ts-written", "py-written", "tampered", "kv-ts-written", "kv-py-written", "upgraded-ts", "upgraded-py"]


def test_email_digests():
    for c in P["email_digest"]:
        assert email_digest(c["list_id"], c["email"]) == c["digest"]
    d = [c["digest"] for c in P["email_digest"]]
    assert d[0] == d[1] and d[2] != d[3]  # ASCII case only


def test_v3_entries_manifest_member_doc_and_archive_byte_identical():
    last = ""
    for c in P["membership_entry"]:
        e = build_membership_entry(IDENT, seq=c["seq"], prev=c["prev"], ts=c["ts"], epoch=c["epoch"], op=c["op"])
        assert canonicalize(e) == c["raw"] and e["v"] == 3
        if c["op"]["op"] == "rotate":
            last = rotate_epoch_id(L, c["epoch"], hash_line(c["raw"]))
    assert last == P["rotate_epoch"]
    m = P["manifest"]
    built = build_manifest(
        IDENT, L, m["created"], m["name"], H(m["key_hex"]), m["app"]["id"], m["app"]["schema"], H(m["nonce_hex"])
    )
    assert canonicalize(built) == m["raw"] and verify_manifest(parse_manifest(json.loads(m["raw"])), IDENT.ed_pub)
    raw = json.loads(P["member_doc"]["raw"])
    assert canonicalize(build_member_doc(IDENT, raw["accounts"], raw["devices"])) == P["member_doc"]["raw"]
    assert validate_member_doc(raw, IDENT.member_id)["accounts"][0]["email_h"] == email_digest(L, "alice@example.com")
    a = P["archive"]
    env = json.loads(a["raw"])
    assert open_archive(H(a["key_hex"]), env).decode() == a["plain"]
    resealed = seal_archive(
        H(a["key_hex"]), list_id=L, epoch=a["epoch"], kid=a["kid"], plain=a["plain"].encode(), nonce=H(a["nonce_hex"])
    )
    assert canonicalize(resealed) == a["raw"] and archive_id(a["raw"].encode()) == a["archive_id"]


def snapshot(d: Path) -> dict[str, bytes]:
    return {p.relative_to(d).as_posix(): p.read_bytes() for p in d.rglob("*") if p.is_file() and ".meta" not in p.parts}


@pytest.mark.parametrize("name", LISTS)
@pytest.mark.parametrize("reader", ["alice", "bob"])
def test_read_v3_lists(name, reader, tmp_path):
    secrets = json.loads((VEC / "lists" / f"{name}.secrets.json").read_text())
    s = secrets["members"][reader]
    dst = tmp_path / name
    shutil.copytree(VEC / "lists" / name, dst)  # read from a copy: the vectors stay frozen
    me = Me(
        identity_from_secrets(s["age_identity"], from_b64(s["ed25519_seed"])),
        device_from_seed(from_b64(s["device_seed"])),
    )
    adapter = LocalDirAdapter(secrets["provider"], s["accountId"], s["email"])
    e = ListEngine.open(adapter, adapter.folder(dst), me, APPS[secrets["app"]["id"]])
    r = e.sync()
    x = json.loads((VEC / "lists" / f"{name}.expected.json").read_text())
    assert [i.as_dict() for i in r.issues] == [dict(sorted(i.items())) for i in x["issues"]]
    assert (r.epoch, r.heads, r.owner, r.active, r.format) == (x["epoch"], x["heads"], x["owner"], x["active"], 3)
    assert e.state_json() == canonicalize(x["state"])
    assert snapshot(dst) == snapshot(VEC / "lists" / name)  # reading writes nothing
    assert [p for p, b in snapshot(dst).items() if EMAIL.search(b)] == []  # no address in clear


def test_upgraded_lists_keep_v2_content_behind_an_archive():
    for name in ("upgraded-ts", "upgraded-py"):
        root = VEC / "lists" / name
        assert json.loads((root / "list.json").read_text())["v"] == 2
        assert len(list((root / "archive").rglob("*.json"))) == 1
        titles = sorted(
            t["title"]
            for t in json.loads((VEC / "lists" / f"{name}.expected.json").read_text())["state"]["tasks"].values()
        )
        assert len(titles) == 3 and sum("in v2" in t for t in titles) == 2
        for p in (root / "members").iterdir():
            assert json.loads(p.read_text())["v"] == 2
