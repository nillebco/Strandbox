"""Format v2 hardening (docs/proposals/0001), Python kernel on a local directory.

Mirrors packages/simulation/test/hardening.test.ts: owner role, removal with and without rotation, ownership
transfer, leave, concurrent rotations, truncation / divergence detection and repair.
"""

import json

import pytest
from forge import Forge

from strandbox.engine import ListEngine, Me
from strandbox.jcs import canonicalize
from strandbox.keys import generate_device, generate_identity
from strandbox.log import hash_line, initial_cursor
from strandbox.membership import build_membership_entry
from strandbox.storage import LocalDirAdapter, MemoryStore, StorageAccessError, StorageExistsError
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


def keys_of(root, epoch):
    return sorted(p.relative_to(root).as_posix() for p in (root / "keys" / epoch).glob("*/*.age"))


def test_owner_removes_without_rotation(tmp_path):
    root, (alice, bob, carol), (A, B, C) = setup(tmp_path, ["alice", "bob", "carol"])
    epoch = A.epoch
    add(C, "from carol")
    A.sync()
    key_files = sorted(p.as_posix() for p in (root / "keys").rglob("*.age"))
    assert A.remove(carol.id) is None
    r = A.sync()
    assert r.owner == alice.id and r.active == sorted([alice.id, bob.id]) and r.epoch == epoch
    assert sorted(p.as_posix() for p in (root / "keys").rglob("*.age")) == key_files  # no key changes
    assert sorted(a["accountId"] for a in alice.adapter.list_access(A.folder)) == ["acct-alice", "acct-bob"]
    with pytest.raises(StorageAccessError):
        C.sync()
    with pytest.raises(StorageAccessError):
        carol.adapter.write(A.folder, carol.log, b"x", create_only=True)
    assert B.sync().active == r.active and titles(B) == ["from carol"]
    assert A.sync().pending == []


def test_known_limit_no_rotation_vs_remove_and_rotate(tmp_path):
    root, (alice, bob, carol, dave), (A, B, C, D) = setup(tmp_path, ["alice", "bob", "carol", "dave"])
    genesis = A.epoch
    # Carol: removed without rotation, then she regains access
    A.remove(carol.id)
    add(A, "written after carol's removal")
    alice.adapter.share(A.folder, "carol@example.com")
    C.sync()
    assert "written after carol's removal" in titles(C)  # she still holds the key
    with pytest.raises(PermissionError, match="not an active member"):
        add(C, "x")
    Forge(root, carol.me, A.list_id).op(genesis, "forged by carol after her removal")
    assert issues(A.sync()) == [] and "forged by carol after her removal" in titles(A)  # no cutoff
    assert [a["accountId"] for a in A.check_access()] == ["acct-carol"]

    # Dave: removed with rotation
    add(D, "from dave, read by the owner")
    A.sync()
    add(D, "from dave, not read by the owner")
    B.sync()
    assert "from dave, not read by the owner" in titles(B)
    epoch = A.remove(dave.id, rotate=True)
    assert epoch != genesis
    add(A, "written after the rotation")
    alice.adapter.share(A.folder, "dave@example.com")
    D.sync()
    assert not D.has_key(epoch) and "written after the rotation" not in titles(D)
    assert sorted(f.split("/")[3] for f in keys_of(root, epoch)) == sorted(f"{m.id}.age" for m in (alice, bob))
    Forge(root, dave.me, A.list_id).op(genesis, "forged by dave after the rotation")
    Forge(root, carol.me, A.list_id).op(genesis, "forged by carol after the rotation")
    for e in (A, B):
        r = e.sync()
        expected = sorted([(carol.log, "beyond rotation cutoff"), (dave.log, "beyond rotation cutoff")])
        assert sorted((i.path, i.reason) for i in r.issues) == expected
        t = titles(e)
        assert "from dave, read by the owner" in t and "forged by carol after her removal" in t
        assert not {
            "from dave, not read by the owner",
            "forged by dave after the rotation",
            "forged by carol after the rotation",
        } & set(t)
    assert A.state_json() == B.state_json()


def forge_membership(root, actor, list_id, epoch, ops_):
    """Appends validly signed membership entries to the actor's own file, bypassing the engine."""
    path = root / "membership" / f"{actor.me.device.device_id}.jsonl"
    path.parent.mkdir(exist_ok=True)
    text = path.read_text() if path.exists() else ""
    lines = text.splitlines()
    seq = json.loads(lines[-1])["seq"] if lines else 0
    prev = hash_line(lines[-1]) if lines else initial_cursor("membership", list_id, actor.me.device.device_id).prev
    for op in ops_:
        seq += 1
        raw = canonicalize(build_membership_entry(actor.me.identity, seq=seq, prev=prev, ts=TS, epoch=epoch, op=op))
        prev, text = hash_line(raw), text + raw + "\n"
    path.write_text(text)
    return f"membership/{actor.me.device.device_id}.jsonl", len(lines)


def test_non_owner_remove_and_rotate_are_refused_ignored_and_reported(tmp_path):
    root, (alice, bob, carol), (A, B, C) = setup(tmp_path, ["alice", "bob", "carol"])
    for write in (lambda: B.remove(carol.id), B.rotate, lambda: B.transfer(carol.id)):
        with pytest.raises(PermissionError, match="only the owner"):
            write()
    forged = [{"op": "remove", "gen": 0, "member": carol.id, "seen": {}}, {"op": "rotate", "gen": 0, "cutoff": {}}]
    mpath, n = forge_membership(root, bob, A.list_id, A.epoch, forged)
    for e in (A, C):
        r = e.sync()
        assert issues(r) == [{"path": mpath, "line": n + i, "reason": "not signed by the owner"} for i in (1, 2)]
        assert r.active == sorted([alice.id, bob.id, carol.id]) and r.heads == [A.epoch]


def test_ownership_transfer(tmp_path):
    root, (alice, bob, carol), (A, B, C) = setup(tmp_path, ["alice", "bob", "carol"])
    with pytest.raises(ValueError, match="another current member"):
        A.transfer(alice.id)
    A.transfer(bob.id)
    for e in (A, B, C):
        assert e.sync().owner == bob.id
    with pytest.raises(PermissionError, match="only the owner"):
        A.remove(carol.id)
    mpath, n = forge_membership(
        root, alice, A.list_id, A.epoch, [{"op": "remove", "gen": 0, "member": carol.id, "seen": {}}]
    )
    rb = B.sync()
    assert issues(rb) == [{"path": mpath, "line": n + 1, "reason": "not signed by the owner"}] and len(rb.active) == 3
    B.remove(carol.id)
    B.remove(alice.id, rotate=True)
    r = B.sync()
    assert r.active == [bob.id] and r.owner == bob.id


def test_leave(tmp_path):
    _root, (alice, _bob, carol), (A, B, C) = setup(tmp_path, ["alice", "bob", "carol"])
    with pytest.raises(PermissionError, match="owner cannot leave"):
        A.leave()
    B.leave()
    for e in (A, C):
        assert e.sync().active == sorted([alice.id, carol.id])
    with pytest.raises(PermissionError, match="not an active member"):
        add(B, "x")
    A.transfer(carol.id)
    A.leave()
    r = C.sync()
    assert (r.owner, r.active, issues(r)) == (carol.id, [carol.id], [])


def test_two_devices_of_the_owner_rotate_concurrently(tmp_path):
    root, (alice, bob, carol), (A, B, _C) = setup(tmp_path, ["alice", "bob", "carol"])
    A2 = ListEngine.open(alice.adapter, A.folder, Me(alice.me.identity, generate_device()), ops.TASKS_APP)
    A.sync()
    add(A, "before")
    A2.sync()
    e1 = A.remove(carol.id, rotate=True)
    e2 = A2.rotate()  # has not seen the removal: its key is wrapped for Carol too
    assert e1 != e2 and any(f.endswith(f"/{carol.id}.age") for f in keys_of(root, e2))
    r1, r2 = A.sync(), A2.sync()
    assert r1.heads == sorted([e1, e2]) == r2.heads and r1.epoch is None
    A.maintain()
    A2.maintain()
    B.sync()
    B.maintain()
    reports = [A.sync(), A2.sync(), B.sync()]
    epoch = reports[0].epoch
    assert epoch is not None
    for r in reports:
        assert (r.epoch, r.heads, issues(r), r.active) == (epoch, [epoch], [], sorted([alice.id, bob.id]))
    kf = keys_of(root, epoch)
    kids = sorted({f.split("/")[2] for f in kf})
    assert len(kids) == 2 and not any(f.endswith(f"/{carol.id}.age") for f in kf)
    add(A, "from device 1")
    add(A2, "from device 2")
    add(B, "from bob")
    for dev in (alice.me.device.device_id, A2.me.device.device_id, bob.me.device.device_id):
        last = json.loads((root / "log" / f"{dev}.jsonl").read_text().splitlines()[-1])
        assert (last["epoch"], last["kid"]) == (epoch, kids[0])
    for e in (A, A2, B):
        e.sync()
    assert titles(A) == ["before", "from bob", "from device 1", "from device 2"]
    assert A.state_json() == A2.state_json() == B.state_json()
    with pytest.raises(StorageExistsError):
        alice.adapter.write(A.folder, kf[0], b"x", create_only=True)


def test_old_epoch_lines_of_a_current_member_are_accepted(tmp_path):
    _root, _actors, (A, B) = setup(tmp_path, ["alice", "bob"])
    epoch = A.rotate()
    add(B, "bob, old epoch")  # Bob has not synced
    assert issues(A.sync()) == [] and titles(A) == ["bob, old epoch"]
    B.sync()
    add(B, "bob, new epoch")
    assert B.epoch == epoch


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
