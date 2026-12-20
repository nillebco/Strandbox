"""Format v3: no email address in clear in a list folder (proposal 0006). Mirrors simulation/test/no-plaintext.test.ts.

`.meta/` is the test adapter's simulated provider (ACL, modifiedBy), not part of the list folder.
"""

import json
import re

from strandbox.engine import ListEngine, Me
from strandbox.keys import generate_device, generate_identity
from strandbox.storage import FileStore, LocalDirAdapter, SyncedDirAdapter
from strandbox_tasks import doc as ops
from strandbox_tasks.api import TaskList

P = "local"
EMAIL = re.compile(rb"[a-z0-9._-]+@example\.com", re.IGNORECASE)


def actor(tmp_path, name):
    return LocalDirAdapter(P, f"acct-{name}", f"{name}@example.com", base=tmp_path), Me(
        generate_identity(), generate_device()
    )


def register(folder, *names):
    (folder / ".meta" / "accounts.json").write_text(json.dumps({f"{n}@example.com": f"acct-{n}" for n in names}))


def plaintext(root):
    return sorted(
        p.relative_to(root).as_posix()
        for p in root.rglob("*")
        if p.is_file() and ".meta" not in p.parts and EMAIL.search(p.read_bytes())
    )


def titles(e):
    return sorted(t["title"] for t in e.state()["tasks"].values() if not t["deleted"])


def read(root, path):
    return json.loads((root / path).read_text())


def test_a_v3_list_never_holds_an_address(tmp_path):
    (aa, am), (ba, bm), (ca, cm) = (actor(tmp_path, n) for n in ("alice", "bob", "carol"))
    A = ListEngine.create(aa, am, ops.TASKS_APP, "l")
    root = tmp_path / "l"
    register(root, "alice", "bob", "carol")
    A.invite("Bob@Example.com")
    B = ListEngine.open(ba, A.folder, bm, ops.TASKS_APP)
    A.sync()
    assert A.admit_pending() == [bm.identity.member_id]
    B.sync()
    TaskList(B).create("Milk")
    A.invite("carol@example.com")
    ListEngine.open(ca, A.folder, cm, ops.TASKS_APP)
    r = A.sync()
    assert r.format == 3 and [(p.member_id, p.admissible) for p in r.pending] == [(cm.identity.member_id, True)]
    A.remove(bm.identity.member_id, rotate=True)
    A.sync()
    assert titles(A) == ["Milk"]
    assert plaintext(root) == []
    assert read(root, "list.json")["v"] == 3
    A.check_access()
    assert A.email_of(cm.identity.member_id) == "carol@example.com"


def _v2_list(tmp_path):
    (aa, am), (ba, bm), (ca, cm), (da, dm) = (actor(tmp_path, n) for n in ("alice", "bob", "carol", "dave"))
    stores = {"a": FileStore(tmp_path / "store-a"), "b": FileStore(tmp_path / "store-b")}
    A = ListEngine.create(aa, am, ops.TASKS_APP, "l", store=stores["a"], create_version=2)
    root = tmp_path / "l"
    register(root, "alice", "bob", "carol", "dave")
    A.invite("bob@example.com")
    B = ListEngine.open(ba, A.folder, bm, ops.TASKS_APP, store=stores["b"])
    A.sync()
    A.admit_pending()
    B.sync()
    TaskList(A).create("Milk")
    TaskList(B).create("Bread")
    A.invite("carol@example.com")
    ListEngine.open(ca, A.folder, cm, ops.TASKS_APP)
    A.sync()
    B.sync()
    return root, stores, (aa, am), (ba, bm), (ca, cm), (da, dm), A, B


def test_the_owner_upgrades_a_v2_list_in_place(tmp_path):
    root, stores, (aa, am), (ba, bm), (ca, cm), _, A, B = _v2_list(tmp_path)
    assert A.sync().format == 2
    assert plaintext(root) == sorted(
        [
            f"members/{am.identity.member_id}.json",
            f"members/{bm.identity.member_id}.json",
            f"members/{cm.identity.member_id}.json",
            f"membership/{am.device.device_id}.jsonl",
        ]
    )
    before = (titles(A), A.sync().active, A.owner, A.epoch)
    A2 = ListEngine.open(aa, A.folder, am, ops.TASKS_APP, store=stores["a"], auto_upgrade=True)
    ra = A2.sync()
    assert ra.format == 3 and ra.issues == [] and plaintext(root) == []
    assert len(list((root / "archive").rglob("*.json"))) == 1
    assert (titles(A2), ra.active, A2.owner, A2.epoch) == before
    B2 = ListEngine.open(ba, A.folder, bm, ops.TASKS_APP, store=stores["b"])
    rb = B2.sync()
    assert (rb.issues, rb.format, rb.active, titles(B2)) == ([], 3, before[1], before[0])
    assert read(root, f"members/{bm.identity.member_id}.json")["v"] == 2
    TaskList(B2).create("Eggs")
    A2.sync()
    assert titles(A2) == ["Bread", "Eggs", "Milk"] and plaintext(root) == []
    C = ListEngine.open(ca, A.folder, cm, ops.TASKS_APP)
    assert not C.has_key() and C.sync().issues == []
    assert [(p.member_id, p.admissible) for p in A2.sync().pending] == [(cm.identity.member_id, True)]
    assert A2.admit_pending() == [cm.identity.member_id]
    rc = C.sync()
    assert (rc.issues, rc.owner, titles(C)) == ([], am.identity.member_id, ["Bread", "Eggs", "Milk"])
    assert plaintext(root) == []


def test_late_v2_entries_are_archived_again(tmp_path):
    root, stores, (aa, am), (ba, bm), _, (da, dm), A, B = _v2_list(tmp_path)
    A2 = ListEngine.open(aa, A.folder, am, ops.TASKS_APP, store=stores["a"], auto_upgrade=True)
    assert plaintext(root) == []
    B.invite("dave@example.com")  # Bob's engine has the pre-upgrade view
    assert plaintext(root) == [f"membership/{bm.device.device_id}.jsonl"]
    assert A2.sync().issues == [] and plaintext(root) == []
    assert len(list((root / "archive").rglob("*.json"))) == 2
    rb = B.sync()
    assert rb.issues == [] and rb.format == 3
    D = ListEngine.open(da, A.folder, dm, ops.TASKS_APP)
    A2.sync()
    assert A2.admit_pending() == [dm.identity.member_id]
    assert D.sync().issues == [] and titles(D) == ["Bread", "Milk"]


def test_explicit_upgrade_and_owner_only(tmp_path):
    root, stores, (aa, am), (ba, bm), _, _, A, _ = _v2_list(tmp_path)
    B2 = ListEngine.open(ba, A.folder, bm, ops.TASKS_APP, store=stores["b"], auto_upgrade=True)
    assert B2.sync().format == 2
    A2 = ListEngine.open(aa, A.folder, am, ops.TASKS_APP, store=stores["a"])
    assert A2.sync().format == 2
    assert A2.upgrade() is True and A2.upgrade() is False
    assert plaintext(root) == [] and B2.sync().format == 3
    assert read(root, f"members/{am.identity.member_id}.json")["v"] == 2


def test_upgrade_on_a_synced_folder(tmp_path):
    """No attestation, no access list: the same upgrade; files are deleted and the deletion syncs."""
    a = SyncedDirAdapter("alice-label", "alice@example.com", base=tmp_path)
    am = Me(generate_identity(), generate_device())
    A = ListEngine.create(a, am, ops.TASKS_APP, "l", create_version=2)
    A.invite("bob@example.com")
    TaskList(A).create("Milk")
    root = tmp_path / "l"
    assert plaintext(root)
    A2 = ListEngine.open(a, A.folder, am, ops.TASKS_APP, auto_upgrade=True)
    assert A2.sync().issues == [] and plaintext(root) == [] and titles(A2) == ["Milk"]
