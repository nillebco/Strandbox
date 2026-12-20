import json

import pytest

from strandbox.engine import ListEngine, Me
from strandbox.jcs import canonicalize
from strandbox.keys import generate_device, generate_identity
from strandbox.members import build_member_doc, device_entry, digest_account
from strandbox.storage import LocalDirAdapter, StorageAccessError
from strandbox_tasks import doc as ops
from strandbox_tasks.api import TaskList

P = "local"


def actor(tmp_path, name):
    return LocalDirAdapter(P, f"acct-{name}", f"{name}@example.com", base=tmp_path), Me(
        generate_identity(), generate_device()
    )


def register(folder, *names):
    meta = folder / ".meta" / "accounts.json"
    meta.write_text(json.dumps({f"{n}@example.com": f"acct-{n}" for n in names}))


def titles(e):
    return sorted(t["title"] for t in e.state()["tasks"].values() if not t["deleted"])


def test_three_members_full_scenario(tmp_path):
    (aa, am), (ba, bm), (ca, cm), (ma, mm) = (actor(tmp_path, n) for n in ("alice", "bob", "carol", "mallory"))
    A = ListEngine.create(aa, am, ops.TASKS_APP, "groceries")
    root = tmp_path / "groceries"
    register(root, "alice", "bob", "carol", "mallory")
    tl = TaskList(A)
    milk = tl.create("Milk", labels=["groceries"])
    for p in root.rglob("*"):
        if p.is_file() and ".meta" not in p.parts:
            assert b"Milk" not in p.read_bytes()

    A.invite("bob@example.com")
    folder = aa.folder(root)
    B = ListEngine.open(ba, folder, bm, ops.TASKS_APP)
    assert not B.has_key() and titles(B) == []

    # Mallory: access outside the protocol + a document impersonating Carol's email
    aa.share(folder, "mallory@example.com")
    ListEngine.open(ma, folder, mm, ops.TASKS_APP)
    fake = generate_identity()
    forged = build_member_doc(
        fake,
        [digest_account(A.list_id, {"provider": P, "account_id": "acct-carol", "email": "carol@example.com"})],
        [device_entry(mm.device, "2026-12-19T10:00:00Z")],
    )
    ma.write(folder, f"members/{fake.member_id}.json", (canonicalize(forged) + "\n").encode())
    A.invite("carol@example.com")

    pend = {p.member_id: p for p in A.sync().pending}
    assert pend[bm.identity.member_id].admissible
    assert "invitation" in pend[mm.identity.member_id].reason
    assert "modifiedBy" in pend[fake.member_id].reason
    assert A.admit_pending() == [bm.identity.member_id]
    assert [a["accountId"] for a in A.check_access()] == ["acct-mallory", "acct-carol"]
    aa.unshare(folder, "mallory@example.com")

    B.sync()
    assert titles(B) == ["Milk"] and B.list_name() == "groceries"

    C = ListEngine.open(ca, folder, cm, ops.TASKS_APP)
    B.sync()
    assert B.admit_pending() == [cm.identity.member_id]
    C.sync()
    assert titles(C) == ["Milk"]

    # concurrent writes
    TaskList(A).set(milk, "title", "Oat milk")
    TaskList(B).done(milk)
    TaskList(C).create("Bread")
    TaskList(B).create("Eggs 🥚", priority=3)
    for e in (C, A, B, A, C):
        e.sync()
    assert A.state_json() == B.state_json() == C.state_json()
    assert titles(A) == ["Bread", "Eggs 🥚", "Oat milk"]

    # removing Carol
    topic = A.state()["settings"]["ntfy_topic"]
    epoch = A.remove(cm.identity.member_id, rotate=True)
    assert epoch.startswith("e_") and A.epoch == epoch
    assert A.state()["settings"]["ntfy_topic"] != topic
    with pytest.raises(StorageAccessError):
        C.sync()
    wrapped = sorted(p.name for p in (root / "keys" / epoch).glob("*/*.age"))
    assert wrapped == sorted(f"{m.identity.member_id}.age" for m in (am, bm))
    B.sync()
    TaskList(B).create("Secret after removal")
    A.sync()
    assert "Secret after removal" in titles(A)

    # tampering: a signed line altered in Bob's log
    log = root / "log" / f"{bm.device.device_id}.jsonl"
    lines = log.read_text().splitlines()
    o = json.loads(lines[0])
    o["ts"] = "2030-01-01T00:00:00Z"
    lines[0] = canonicalize(o)
    log.write_text("\n".join(lines) + "\n")
    A2 = ListEngine.open(aa, folder, Me(am.identity, generate_device()), ops.TASKS_APP)
    issues = {(i.path, i.line, i.reason) for i in A2.sync().issues}
    assert (f"log/{bm.device.device_id}.jsonl", 1, "invalid signature") in issues
    assert "Eggs 🥚" not in titles(A2)


def test_unknown_format_version_refused(tmp_path):
    aa, am = actor(tmp_path, "alice")
    A = ListEngine.create(aa, am, ops.TASKS_APP, "l")
    p = tmp_path / "l" / "list.json"
    m = json.loads(p.read_text())
    m["v"] = 4
    p.write_text(json.dumps(m))
    with pytest.raises(ValueError, match="version"):
        ListEngine.open(aa, A.folder, am, ops.TASKS_APP)


def test_operations_api_validation(tmp_path):
    aa, am = actor(tmp_path, "alice")
    tl = TaskList(ListEngine.create(aa, am, ops.TASKS_APP, "l"))
    tid = tl.create("x", due="2026-12-24")
    assert tl.set(tid, "priority", 3)
    assert not tl.set(tid, "priority", 3)  # empty transaction: no line
    with pytest.raises(ValueError):
        tl.set(tid, "unknown", 1)
    tl.delete(tid)
    assert tid not in tl.tasks() and tl.tasks(include_deleted=True)[tid]["deleted"] is True
    assert {"title", "notes", "labels"} <= ops.FIELDS
