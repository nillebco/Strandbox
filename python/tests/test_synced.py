"""SyncedDirAdapter: a list directory kept in sync by a desktop client (docs/proposals/0002).

Unit tests of the adapter and of the kernel rules it triggers, then a simulation with separate
"machines" (separate homes and separate copies of the list directory) driven through the CLI.
"""

import json

import pytest
from syncsim import SyncClient
from typer.testing import CliRunner

from strandbox.engine import ListEngine, Me
from strandbox.keys import fingerprint, generate_device, generate_identity
from strandbox.storage import (
    LocalDirAdapter,
    StorageAccessError,
    StorageConflictError,
    StorageExistsError,
    SyncedDirAdapter,
    is_conflict_copy,
    is_format_path,
)
from strandbox_tasks import doc as ops
from strandbox_tasks.cli import app

M = "a" * 24
D = "d_" + "b" * 16
E = "e_" + "c" * 32
K = "k_" + "d" * 16


def test_only_format_paths_are_files_of_the_list():
    good = ["list.json", f"members/{M}.json", f"keys/{E}/{K}/{M}.age", f"log/{D}.jsonl", f"membership/{D}.jsonl"]
    assert all(is_format_path(p) for p in good)
    junk = [
        ".DS_Store", "log/.DS_Store", "desktop.ini", "Icon\r", f"log/{D}.jsonl.part", f"log/.{D}.jsonl.sb-tmp-0a1b2c",
        f"log/{D}.jsonl.gdoc", f"log/{D} (conflicted copy).jsonl", f"members/{M} (1).json", "notes.txt",
        f"log/{D}.JSONL", f"keys/{E}/{M}.age", "list (Bob's conflicted copy 2026-12-21).json", ".meta/acl.json",
    ]  # fmt: skip
    assert not any(is_format_path(p) for p in junk)


def test_conflict_copies_are_recognised_and_nothing_else():
    copies = [
        f"log/{D} (conflicted copy).jsonl", f"log/{D} (1).jsonl", f"membership/{D} (Bob's conflicted copy 2026-12-21).jsonl",
        f"members/{M} (1).json", f"keys/{E}/{K}/{M} (conflicted copy).age", "list (conflicted copy).json",
    ]  # fmt: skip
    assert all(is_conflict_copy(p) for p in copies)
    others = [
        f"log/{D}.jsonl",
        "log/.DS_Store",
        f"log/.{D}.jsonl.sb-tmp-0a1b2c",
        "notes.txt",
        f"other/{D} (1).jsonl",
        ".meta/acl.json",
    ]
    assert not any(is_conflict_copy(p) for p in others)


def test_adapter_lists_only_format_files_and_writes_atomically(tmp_path):
    a = SyncedDirAdapter("alice", "alice@example.com", base=tmp_path)
    f = a.create_folder("shared")
    root = tmp_path / "shared"
    assert (a.capabilities.attestation, a.capabilities.access_list, a.capabilities.create_only) == (False, False, False)
    meta = a.write(f, f"log/{D}.jsonl", b"one\n", create_only=True)
    assert meta.modified_by is None
    with pytest.raises(StorageExistsError):
        a.write(f, f"log/{D}.jsonl", b"other\n", create_only=True)
    with pytest.raises(StorageConflictError):
        a.write(f, f"log/{D}.jsonl", b"one\ntwo\n", "stale-rev")
    a.write(f, f"log/{D}.jsonl", b"one\ntwo\n", meta.rev)
    with pytest.raises(StorageAccessError):
        a.write(f, "notes.txt", b"x", create_only=True)
    # what a sync client and an OS leave around
    (root / ".DS_Store").write_bytes(b"\x00")
    (root / "log" / ".DS_Store").write_bytes(b"\x00")
    (root / "log" / f"{D}.jsonl.part").write_bytes(b"half")
    (root / "log" / f"{D} (conflicted copy).jsonl").write_bytes(b"one\nother\n")
    (root / "log" / f".{D}.jsonl.sb-tmp-123456").write_bytes(b"tmp")
    assert [m.path for m in a.list(f, "")] == [f"log/{D}.jsonl"]
    assert a.conflict_copies(f) == [f"log/{D} (conflicted copy).jsonl"]
    assert a.read(f, f"log/{D}.jsonl") == b"one\ntwo\n"
    # no temporary file is left behind by the adapter itself, no shared metadata directory exists
    ours = sorted(p.name for p in (root / "log").iterdir() if "sb-tmp" in p.name)
    assert ours == [f".{D}.jsonl.sb-tmp-123456"] and not (root / ".meta").exists()
    a.share(f, "bob@example.com")  # nothing to do, nothing written
    with pytest.raises(StorageAccessError, match="access list unavailable"):
        a.list_access(f)
    with pytest.raises(StorageExistsError):
        (root / "list.json").write_text("{}")
        a.create_folder("shared")


def machine(tmp_path, name):
    adapter = SyncedDirAdapter(name, f"{name}@example.com", base=tmp_path / name)
    return adapter, Me(generate_identity(), generate_device())


def words(me):
    return " ".join(fingerprint(me.identity.ed_pub, me.identity.age_recipient))


def test_admission_needs_the_fingerprint_when_the_storage_has_no_attestation(tmp_path):
    (aa, am), (ba, bm) = machine(tmp_path, "alice"), machine(tmp_path, "bob")
    A = ListEngine.create(aa, am, ops.TASKS_APP, "list")
    sync = SyncClient(tmp_path / "alice" / "list", tmp_path / "bob" / "list")
    A.invite("bob@example.com")
    sync.sync()
    B = ListEngine.open(ba, ba.folder(tmp_path / "bob" / "list"), bm, ops.TASKS_APP)
    sync.sync()
    r = A.sync()
    assert [(p.member_id, p.email, p.admissible, p.reason) for p in r.pending] == [
        (bm.identity.member_id, "bob@example.com", False, "fingerprint confirmation required")
    ]
    assert r.access_without_key is None and A.check_access() is None  # unavailable, not "nobody"
    assert A.admit_pending() == []  # never automatic
    with pytest.raises(ValueError, match="fingerprint mismatch"):
        A.admit(bm.identity.member_id, words(am))  # someone else's six words
    with pytest.raises(ValueError, match="fingerprint confirmation required"):
        A.admit(bm.identity.member_id)
    # an impostor who can write to the folder claims Bob's email: the fingerprint Bob read out does not match
    (ia, im) = (
        SyncedDirAdapter("mallory", "bob@example.com", base=tmp_path / "alice"),
        Me(generate_identity(), generate_device()),
    )
    ListEngine.open(ia, A.folder, im, ops.TASKS_APP)
    A.sync()
    with pytest.raises(ValueError, match="fingerprint mismatch"):
        A.admit(im.identity.member_id, words(bm))
    A.admit(bm.identity.member_id, "  " + words(bm).upper() + " ")  # case and spaces do not matter
    sync.sync()
    assert B.sync().active == sorted([am.identity.member_id, bm.identity.member_id])
    assert B.has_key()
    # without an invitation the fingerprint is not enough
    (ca, cm) = machine(tmp_path, "alice")[0], Me(generate_identity(), generate_device())
    ca._acct = {"accountId": "carol", "email": "carol@example.com"}
    ListEngine.open(ca, A.folder, cm, ops.TASKS_APP)
    A.sync()
    with pytest.raises(ValueError, match="no valid invitation"):
        A.admit(cm.identity.member_id, words(cm))


def test_attested_storage_is_unchanged(tmp_path):
    aa = LocalDirAdapter("local", "acct-alice", "alice@example.com", base=tmp_path)
    assert aa.capabilities.attestation and aa.capabilities.access_list and aa.capabilities.create_only
    A = ListEngine.create(aa, Me(generate_identity(), generate_device()), ops.TASKS_APP, "l")
    assert A.sync().access_without_key == [] and A.check_access() == []


def test_partial_line_conflict_copy_and_junk_do_not_break_a_sync(tmp_path):
    (aa, am), (ba, bm) = machine(tmp_path, "alice"), machine(tmp_path, "bob")
    A = ListEngine.create(aa, am, ops.TASKS_APP, "list")
    da, db = tmp_path / "alice" / "list", tmp_path / "bob" / "list"
    sync = SyncClient(da, db)
    A.invite("bob@example.com")
    sync.sync()
    B = ListEngine.open(ba, ba.folder(db), bm, ops.TASKS_APP)
    sync.sync()
    A.sync()
    A.admit(bm.identity.member_id, words(bm))
    for t in ("a1", "a2", "a3"):
        A.transact(lambda d, t=t: ops.create_task(d, t))
    log = f"log/{am.device.device_id}.jsonl"
    full = (da / log).read_bytes()
    titles = lambda e: sorted(t["title"] for t in e.state()["tasks"].values())  # noqa: E731

    # the file arrives half-written: the last line is cut in the middle
    cut = full.rindex(b"\n", 0, len(full) - 1) + 40
    sync.sync(partial={log: cut})
    assert (db / log).read_bytes() == full[:cut]
    r = B.sync()
    assert [i.as_dict() for i in r.issues] == [] and titles(B) == ["a1", "a2"]  # the partial line waits, no issue
    sync.sync()
    assert [i.as_dict() for i in B.sync().issues] == [] and titles(B) == ["a1", "a2", "a3"]

    # later the sync client briefly shows an older, shorter version: reported, harmless, and gone at the next pass
    (db / log).write_bytes(full[: full.rindex(b"\n", 0, len(full) - 1) + 1])
    r = B.sync()
    assert [i.as_dict() for i in r.issues] == [{"path": log, "reason": "file truncated"}] and titles(B) == [
        "a1",
        "a2",
        "a3",
    ]
    (db / log).write_bytes(full)
    assert B.sync().issues == []

    # junk and a conflict copy of a format file
    (db / ".DS_Store").write_bytes(b"\x00")
    (db / "log" / "~$temp.tmp").write_bytes(b"x")
    copy = f"log/{am.device.device_id} (conflicted copy).jsonl"
    (db / copy).write_bytes(full[:100])
    r = B.sync()
    assert [i.as_dict() for i in r.issues] == [{"path": copy, "reason": "conflict copy"}] and titles(B) == [
        "a1",
        "a2",
        "a3",
    ]
    B.transact(lambda d: ops.create_task(d, "b1"))  # writing still works
    (db / copy).unlink()
    assert B.sync().issues == []


# ---------------------------------------------------------------------------------------------------------
# Simulation: three machines, each with its own home and its own copy of the list directory, CLI only.

runner = CliRunner()


class Machine:
    def __init__(self, tmp_path, name):
        self.name, self.home, self.rec = name, tmp_path / name / "home", tmp_path / name / "recovery.txt"
        self.dir = tmp_path / name / "Drive" / "family-tasks"
        (tmp_path / name).mkdir()
        out = self.run("init", "--email", f"{name}@example.com", "--recovery-out", self.rec, with_list=False)
        self.member_id = out.split("member_id=")[1].split()[0]
        self.fingerprint = out.split("fingerprint: ")[1].strip()

    def run(self, cmd, *args, with_list=True, ok=True):
        argv = [cmd, "--home", self.home, "--recovery-file", self.rec, *([self.dir] if with_list else []), *args]
        if cmd == "init":
            argv = [cmd, "--home", self.home, *args]
        r = runner.invoke(app, [str(a) for a in argv])
        assert (r.exit_code == 0) is ok, r.output + repr(r.exception)
        return r.output if ok else str(r.exception) + r.output

    def report(self):
        return json.loads(self.run("sync"))

    def titles(self):
        return sorted(t["title"] for t in json.loads(self.run("list", "--json")).values())


def test_three_machines_on_a_synced_folder(tmp_path):
    alice, bob, carol = (Machine(tmp_path, n) for n in ("alice", "bob", "carol"))
    ab, ac = SyncClient(alice.dir, bob.dir), SyncClient(alice.dir, carol.dir)

    def settle():
        for _ in range(2):
            ab.sync()
            ac.sync()

    # create (in a folder that already exists: the one Alice shared in her provider's app), invite
    alice.dir.mkdir(parents=True)
    (alice.dir / ".DS_Store").write_bytes(b"\x00")
    alice.run("create", "--name", "Family")
    assert "share this folder with bob@example.com" in alice.run("invite", "bob@example.com")
    alice.run("invite", "carol@example.com")
    assert not (alice.dir / ".meta").exists()
    settle()

    # join: each invitee gets its member id and six words to pass on by another channel
    out = bob.run("join")
    assert "pending admission" in out and bob.member_id in out and bob.fingerprint in out
    carol.run("join")
    settle()
    report = alice.report()
    assert report["access_without_key"] == "access list unavailable for this storage"
    assert {p["member_id"]: (p["email"], p["reason"]) for p in report["pending"]} == {
        bob.member_id: ("bob@example.com", "fingerprint confirmation required"),
        carol.member_id: ("carol@example.com", "fingerprint confirmation required"),
    }
    assert bob.fingerprint not in json.dumps(report)  # never shown to the admitter by its own client

    # admit by fingerprint: bare `admit` is refused, a wrong fingerprint is refused
    assert "no attestation" in alice.run("admit", ok=False)
    assert "fingerprint mismatch" in alice.run(
        "admit", "--member", bob.member_id, "--fingerprint", carol.fingerprint, ok=False
    )
    alice.run("admit", "--member", bob.member_id, "--fingerprint", bob.fingerprint)
    settle()
    bob.run("admit", "--member", carol.member_id, "--fingerprint", carol.fingerprint)  # any member can admit
    settle()
    for m in (alice, bob, carol):
        r = m.report()
        assert (
            r["active"] == sorted(x.member_id for x in (alice, bob, carol)) and r["issues"] == [] and r["pending"] == []
        )

    # concurrent adds on the three machines, with a delay, then convergence
    alice.run("add", "from alice")
    bob.run("add", "from bob")
    carol.run("add", "from carol")
    assert bob.titles() == ["from bob"]  # nothing has synced yet
    ab.sync()
    assert bob.titles() == ["from alice", "from bob"]
    settle()
    states = {m.run("state") for m in (alice, bob, carol)}
    assert len(states) == 1 and alice.titles() == ["from alice", "from bob", "from carol"]

    # a half-synced file, then a conflict copy made by the sync client: no crash, reported, harmless
    alice.run("add", "second from alice")
    log = next(p for p in (alice.dir / "log").iterdir() if p.read_bytes() != (bob.dir / "log" / p.name).read_bytes())
    rel = f"log/{log.name}"
    ab.sync(partial={rel: len(log.read_bytes()) - 25})
    assert bob.report()["issues"] == [] and "second from alice" not in bob.titles()
    ab.sync()
    assert "second from alice" in bob.titles()
    (bob.dir / rel).write_bytes(
        (bob.dir / rel).read_bytes()[:-30] + b"x" * 30
    )  # a local program damaged Alice's file on Bob's machine
    alice.run("add", "third from alice")
    ab.sync()
    assert ab.conflicts == [rel.replace(".jsonl", " (conflicted copy).jsonl")]
    r = bob.report()
    assert r["issues"] == [{"path": ab.conflicts[0], "reason": "conflict copy"}] and "third from alice" in bob.titles()
    for m in (alice, bob):
        (m.dir / ab.conflicts[0]).unlink()
    settle()
    assert carol.report()["issues"] == [] and "third from alice" in carol.titles()

    # only the owner removes; the removal takes effect in the provider when Alice stops sharing (here: the copy stops)
    assert "only the owner" in bob.run("remove", carol.member_id, ok=False)
    alice.run("remove", carol.member_id)
    ac.stopped = True
    settle()
    assert bob.report()["active"] == sorted([alice.member_id, bob.member_id])
    alice.run("add", "after carol's removal")
    settle()
    assert "after carol's removal" in bob.titles() and "after carol's removal" not in carol.titles()

    # rotate: a new epoch for Alice and Bob; even if Carol's folder synced again she would hold no key for it
    genesis = alice.report()["epoch"]
    epoch = alice.run("rotate").strip()
    alice.run("add", "after the rotation")
    settle()
    r = bob.report()
    assert (r["epoch"], r["heads"], r["issues"]) == (epoch, [epoch], []) and epoch != genesis
    assert "after the rotation" in bob.titles()
    bob.run("add", "bob after the rotation")
    settle()
    assert alice.run("state") == bob.run("state")
    ac.stopped = False
    settle()  # the share is restored by mistake
    assert "after carol's removal" in carol.titles()  # removal without rotation: still readable
    assert "after the rotation" not in carol.titles()  # after the rotation: not any more
    assert sorted(p.name for p in (alice.dir / "keys" / epoch).glob("*/*.age")) == sorted(
        f"{m.member_id}.age" for m in (alice, bob)
    )
