"""Format v2 hardening (docs/proposals/0001), Python kernel on a local directory.

Mirrors packages/simulation/test/hardening.test.ts: concurrent removals, removal cutoff, old-epoch lines,
truncation / divergence detection and repair.
"""

import json

import pytest
from forge import Forge

from strandbox.engine import ListEngine, Me
from strandbox.jcs import canonicalize
from strandbox.keys import generate_device, generate_identity
from strandbox.log import hash_line, initial_cursor
from strandbox.membership import build_membership_entry
from strandbox.storage import LocalDirAdapter, MemoryStore, StorageExistsError
from strandbox_tasks import doc as ops

P = "local"
TS = "2027-01-01T00:00:00Z"


class Actor:
    def __init__(self, tmp_path, name):
        self.name = name
        self.adapter = LocalDirAdapter(P, f"acct-{name}", f"{name}@example.com", base=tmp_path)
        self.me = Me(generate_identity(), generate_device())

    @property
    def id(self):
        return self.me.identity.member_id

    @property
    def log(self):
        return f"log/{self.me.device.device_id}.jsonl"


def setup(tmp_path, names):
    actors = [Actor(tmp_path, n) for n in names]
    alice = actors[0]
    A = ListEngine.create(alice.adapter, alice.me, ops.TASKS_APP, "list")
    root = tmp_path / "list"
    (root / ".meta" / "accounts.json").write_text(json.dumps({f"{n}@example.com": f"acct-{n}" for n in names}))
    engines = [A]
    for o in actors[1:]:
        A.invite(f"{o.name}@example.com")
        engines.append(ListEngine.open(o.adapter, A.folder, o.me, ops.TASKS_APP))
        A.sync()
        A.admit_pending()
    for e in engines:
        e.sync()
    return root, actors, engines


def add(e, title):
    e.transact(lambda d: ops.create_task(d, title))


def titles(e):
    return sorted(t["title"] for t in e.state()["tasks"].values())


def issues(report):
    return [i.as_dict() for i in report.issues]


def test_concurrent_removals_converge(tmp_path):
    root, (alice, bob, carol, dave), (A, B, _C, _D) = setup(tmp_path, ["alice", "bob", "carol", "dave"])
    add(A, "before")
    B.sync()
    ea = A.remove(carol.id)  # Bob has not seen it
    eb = B.remove(dave.id)  # Alice has not seen it
    ra, rb = A.sync(), B.sync()
    assert ra.heads == sorted([ea, eb]) == rb.heads and ra.epoch is None

    A.maintain()  # both merge before either sees the other's merge
    B.maintain()
    sa, sb = A.sync(), B.sync()
    assert sa.epoch is not None and sa.epoch == sb.epoch and sa.heads == [sa.epoch]
    assert sa.active == sorted([alice.id, bob.id]) == sb.active
    assert issues(sa) == []

    key_files = sorted(p.relative_to(root).as_posix() for p in (root / "keys" / sa.epoch).glob("*/*.age"))
    kids = sorted({f.split("/")[2] for f in key_files})
    assert len(kids) == 2 and len(key_files) == 4
    add(A, "from alice")
    add(B, "from bob")
    for who in (alice, bob):
        last = json.loads((root / who.log).read_text().splitlines()[-1])
        assert last["epoch"] == sa.epoch and last["kid"] == kids[0]
    A.sync()
    B.sync()
    assert titles(A) == ["before", "from alice", "from bob"] and A.state_json() == B.state_json()
    assert A.state()["settings"]["epoch"] == sa.epoch

    before = sorted(p.as_posix() for p in root.rglob("*") if p.is_file() and ".meta" not in p.parts)
    A.maintain()
    B.maintain()
    assert sorted(p.as_posix() for p in root.rglob("*") if p.is_file() and ".meta" not in p.parts) == before
    with pytest.raises(StorageExistsError):
        alice.adapter.write(A.folder, key_files[0], b"x", create_only=True)
    assert not any(f.endswith(f"/{gone.id}.age") for gone in (carol, dave) for f in key_files)


def test_removed_member_lines_beyond_cutoff_and_late_membership_entries(tmp_path):
    root, (alice, bob, carol), (A, B, C) = setup(tmp_path, ["alice", "bob", "carol"])
    genesis = A.epoch
    add(C, "carol 1")
    A.sync()
    add(C, "carol 2 (alice has not read it)")
    B.sync()
    assert "carol 2 (alice has not read it)" in titles(B)
    doc_before = B.doc

    epoch = A.remove(carol.id)
    rb = B.sync()
    assert [(i.path, i.reason) for i in rb.issues] == [(carol.log, "beyond removal cutoff")]
    assert titles(B) == ["carol 1"] and B.doc is not doc_before and B.state_json() == A.state_json()

    # Carol kept write access: a line at the old epoch, a back-dated admit and a back-dated removal of Bob
    Forge(root, carol.me, A.list_id).op(genesis, "carol after removal, old epoch")
    puppet = generate_identity()
    dev = carol.me.device.device_id
    e1 = build_membership_entry(
        carol.me.identity,
        seq=1,
        prev=initial_cursor("membership", A.list_id, dev).prev,
        ts=TS,
        epoch=genesis,
        op={"op": "admit", "member": puppet.member_id},
    )
    e2 = build_membership_entry(
        carol.me.identity,
        seq=2,
        prev=hash_line(canonicalize(e1)),
        ts=TS,
        epoch=genesis,
        op={"op": "remove", "member": bob.id, "seen": {}, "cutoff": {}},
    )
    (root / "membership").mkdir(exist_ok=True)
    (root / "membership" / f"{dev}.jsonl").write_text(canonicalize(e1) + "\n" + canonicalize(e2) + "\n")

    for e in (A, B):
        r = e.sync()
        assert r.epoch == epoch and r.active == sorted([alice.id, bob.id])
        assert [(i.path, i.reason) for i in r.issues] == [(carol.log, "beyond removal cutoff")]
        assert titles(e) == ["carol 1"]
    add(B, "bob still here")
    A.sync()
    assert titles(A) == ["bob still here", "carol 1"]


def test_old_epoch_lines_of_a_remaining_member(tmp_path):
    root, (_alice, bob, carol), (A, B, _C) = setup(tmp_path, ["alice", "bob", "carol"])
    genesis = A.epoch
    epoch = A.remove(carol.id)
    add(B, "bob, before seeing the removal")  # written at the old epoch, after the removal exists
    assert issues(A.sync()) == [] and titles(A) == ["bob, before seeing the removal"]

    B.sync()
    add(B, "bob, new epoch")  # an honest client checkpoints its new view first
    lines = [json.loads(x) for x in (root / bob.log).read_text().splitlines()]
    assert [(x["t"], x.get("epoch")) for x in lines[-2:]] == [("cp", None), ("op", epoch)]

    Forge(root, bob.me, A.list_id).op(genesis, "bob, old epoch after the checkpoint")
    r = A.sync()
    assert issues(r) == [{"path": bob.log, "line": len(lines) + 1, "reason": "stale epoch"}]
    assert titles(A) == ["bob, before seeing the removal", "bob, new epoch"]
    B.sync()
    add(B, "bob, new epoch again")
    A.sync()
    assert "bob, new epoch again" in titles(A)


def test_truncated_diverged_deleted_logs_are_detected_and_repaired(tmp_path):
    root, (alice, bob), (A, B) = setup(tmp_path, ["alice", "bob"])
    for t in ("b1", "b2", "b3"):
        add(B, t)
    A.sync()
    A.checkpoint()  # Alice attests the heads she has seen
    path = root / bob.log
    full = path.read_text()

    def fresh():
        me = Me(alice.me.identity, generate_device())
        return ListEngine.open(alice.adapter, A.folder, me, ops.TASKS_APP, store=MemoryStore())

    # truncation
    path.write_text("\n".join(full.splitlines()[:-2]) + "\n")
    r = A.sync()
    assert issues(r) == [{"path": bob.log, "reason": "file truncated"}] and titles(A) == ["b1", "b2", "b3"]
    N = fresh()
    assert issues(N.sync()) == [{"path": bob.log, "reason": "file truncated"}] and titles(N) == ["b1"]
    assert B.sync().repaired == [bob.log] and path.read_text() == full
    assert B.sync().repaired == [] and issues(A.sync()) == [] and issues(N.sync()) == []
    assert titles(N) == ["b1", "b2", "b3"]

    # divergence
    path.write_text("\n".join(full.splitlines()[:-1]) + "\n")
    Forge(root, bob.me, A.list_id).op(A.epoch, "forged b3")
    r = A.sync()
    assert issues(r) == [{"path": bob.log, "reason": "chain diverged"}] and titles(A) == ["b1", "b2", "b3"]
    assert issues(fresh().sync()) == [{"path": bob.log, "reason": "chain diverged"}]
    with pytest.raises(ValueError, match="restore refused"):
        A.restore_file(bob.log)
    assert B.sync().repaired == [bob.log] and issues(A.sync()) == []

    # deletion, owner gone: explicit restore by another member
    path.unlink()
    r = A.sync()
    assert issues(r) == [{"path": bob.log, "reason": "file missing"}] and r.repaired == []
    assert titles(A) == ["b1", "b2", "b3"]
    A.restore_file(bob.log)
    assert path.read_text() == full and issues(A.sync()) == []
    with pytest.raises(ValueError, match="restore refused"):
        A.restore_file(bob.log)

    # membership log
    mlog = f"membership/{alice.me.device.device_id}.jsonl"
    mfull = (root / mlog).read_text()
    (root / mlog).write_text(mfull.splitlines()[0] + "\n")
    r = B.sync()
    assert issues(r) == [{"path": mlog, "reason": "file truncated"}] and r.active == sorted([alice.id, bob.id])
    assert A.sync().repaired == [mlog] and issues(B.sync()) == []
