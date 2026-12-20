"""Generates the format v3 vectors written by Python: v3/lists/{py-written,kv-py-written,upgraded-py}/.

Usage: cd python && uv run python scripts/gen_vectors.py   (re-run only when the format changes)
The v1 and v2 vectors (test-vectors/v1/, test-vectors/v2/) are frozen and never regenerated.
"""

import json
import shutil
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

from strandbox.encoding import b64
from strandbox.engine import ListEngine, Me
from strandbox.jcs import canonicalize
from strandbox.keys import generate_device, generate_identity
from strandbox.log import genesis_prev
from strandbox.membership import build_membership_entry
from strandbox.storage import LocalDirAdapter
from strandbox_tasks import doc as ops

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
from forge import Forge  # noqa: E402
from kvnotes import KV_APP, kv_append, kv_put, kv_remove  # noqa: E402

ROOT = Path(__file__).resolve().parents[2] / "test-vectors" / "v3"
PROVIDER = "memory"  # same provider as the TS simulation, for interoperability
_t = [datetime(2026, 12, 20, 9, 0, 0, tzinfo=UTC)]


def now() -> str:
    _t[0] += timedelta(seconds=1)
    return _t[0].strftime("%Y-%m-%dT%H:%M:%SZ")


def people(lists: Path, names: list[str]) -> dict:
    out = {}
    for n in names:
        acct = {"accountId": f"acct-{n}", "email": f"{n}@example.com"}
        adapter = LocalDirAdapter(PROVIDER, acct["accountId"], acct["email"], base=lists)
        out[n] = (adapter, Me(generate_identity(), generate_device()), acct)
    return out


def write_expected(lists: Path, name: str, engine: ListEngine, report, actors: dict, app) -> None:
    expected = {
        "epoch": report.epoch,
        "heads": report.heads,
        "owner": report.owner,
        "active": report.active,
        "issues": [
            {"path": i.path, **({"line": i.line} if i.line is not None else {}), "reason": i.reason}
            for i in report.issues
        ],
        "format": report.format,
        "state": engine.state(),
    }
    (lists / f"{name}.expected.json").write_text(json.dumps(expected, indent=1, ensure_ascii=False) + "\n")
    secrets = {
        "warning": "TEST KEYS ONLY — never reuse",
        "provider": PROVIDER,
        "app": {"id": app.id, "schema": app.schema},
        "list_id": engine.list_id,
        "readers": ["alice", "bob"],
        "members": {
            n: {
                "member_id": me.identity.member_id,
                "age_identity": me.identity.age_identity,
                "ed25519_seed": b64(me.identity.ed_seed),
                "device_seed": b64(me.device.seed),
                **acct,
            }
            for n, (_, me, acct) in actors.items()
        },
    }
    (lists / f"{name}.secrets.json").write_text(json.dumps(secrets, indent=1, ensure_ascii=False) + "\n")


def start(lists: Path, name: str, actors: dict, app) -> list[ListEngine]:
    """The first actor creates the list and admits the others."""
    target = lists / name
    shutil.rmtree(target, ignore_errors=True)
    (first, *others) = actors.values()
    A = ListEngine.create(first[0], first[1], app, name, now=now)
    accounts = {a["email"]: a["accountId"] for _, _, a in actors.values()}
    (target / ".meta" / "accounts.json").write_text(json.dumps(accounts, indent=1, sort_keys=True))
    engines = [A]
    for adapter, me, acct in others:
        A.invite(acct["email"])
        engines.append(ListEngine.open(adapter, A.folder, me, app, now=now))
        A.sync()
        A.admit_pending()
    for e in engines:
        e.sync()
    return engines


def tasks_list(lists: Path) -> None:
    """A `tasks` list exercising what v2 adds: owner role, removal with/without rotation, leave, transfer, merge."""
    actors = people(lists, ["alice", "bob", "carol", "dave"])
    A, B, C, D = start(lists, "py-written", actors, ops.TASKS_APP)
    root = lists / "py-written"
    genesis = A.epoch
    alice, bob, carol = (actors[n][1] for n in ("alice", "bob", "carol"))
    A.transact(lambda d: ops.create_task(d, "Fix the leak", priority=3, labels=["roof"], task_id="T-LEAK"))
    C.transact(lambda d: ops.create_task(d, "Mow the lawn", due="2027-04-01", task_id="T-MOW"))
    D.transact(lambda d: ops.create_task(d, "Buy light bulbs 💡", labels=["groceries", "home"], task_id="T-BULB"))
    for e in (A, B, C, D):
        e.sync()
    B.transact(lambda d: ops.done(d, "T-MOW"))
    A.sync()
    # the owner removes Carol without rotation: a line she writes afterwards is still accepted
    A.remove(carol.identity.member_id)
    Forge(root, carol, A.list_id, now()).op(genesis, "from carol, after her removal (no rotation)")
    # Dave leaves; Bob (not the owner) forges a removal of the owner
    D.sync()
    D.leave()
    forged = build_membership_entry(
        bob.identity,
        seq=1,
        prev=genesis_prev("membership", A.list_id, bob.device.device_id),
        ts=now(),
        epoch=genesis,
        op={"op": "remove", "gen": 0, "member": alice.identity.member_id, "seen": {}},
    )
    (root / "membership" / f"{bob.device.device_id}.jsonl").write_text(canonicalize(forged) + "\n")
    # two devices of the owner rotate concurrently, then both merge
    A2 = ListEngine.open(actors["alice"][0], A.folder, Me(alice.identity, generate_device()), ops.TASKS_APP, now=now)
    A.sync()
    A.rotate()
    A2.rotate()
    A.sync()
    A2.sync()
    A.maintain()
    A2.maintain()
    A.sync()
    B.sync()
    A.transact(lambda d: ops.delete(d, "T-BULB"))
    B.transact(lambda d: ops.create_task(d, "After the merge (Python)", parent="T-LEAK", task_id="T-AFTER"))
    A.checkpoint()
    # after the rotation Carol's lines are cut at what the owner had read
    Forge(root, carol, A.list_id, now()).op(genesis, "from carol, after the rotation")
    # ownership goes to Bob
    A.sync()
    A.transfer(bob.identity.member_id)
    B.sync()
    B.transact(lambda d: ops.create_task(d, "From the new owner", task_id="T-OWNER"))
    report = A.sync()
    B.sync()
    assert A.state_json() == B.state_json()
    assert len(report.issues) == 2 and report.epoch is not None and report.owner == bob.identity.member_id
    write_expected(lists, "py-written", A, report, actors, ops.TASKS_APP)


def kv_list(lists: Path) -> None:
    """List of the second domain (kvnotes), written by Python."""
    actors = people(lists, ["alice", "bob"])
    A, B = start(lists, "kv-py-written", actors, KV_APP)
    A.transact(lambda d: kv_put(d, "wifi", "guests ☕"))
    A.transact(lambda d: kv_append(d, "created by alice (Python)"))
    B.sync()
    B.transact(lambda d: kv_put(d, "gate-code", "ask ☎"))
    B.transact(lambda d: kv_append(d, "bob was here"))
    A.transact(lambda d: kv_put(d, "temp", "x"))
    A.sync()
    A.transact(lambda d: kv_remove(d, "temp"))
    B.sync()
    report = A.sync()
    assert A.state_json() == B.state_json()
    write_expected(lists, "kv-py-written", A, report, actors, KV_APP)


def upgraded_list(lists: Path) -> None:
    """A list created in v2 (two members, a pending invitation) and upgraded in place by its owner (§ 8.7)."""
    name = "upgraded-py"
    shutil.rmtree(lists / name, ignore_errors=True)
    actors = people(lists, ["alice", "bob", "carol"])
    (aa, am, _), (ba, bm, _), (ca, cm, _) = actors.values()
    A = ListEngine.create(aa, am, ops.TASKS_APP, name, now=now, create_version=2)
    accounts = {a["email"]: a["accountId"] for _, _, a in actors.values()}
    (lists / name / ".meta" / "accounts.json").write_text(json.dumps(accounts, indent=1, sort_keys=True))
    A.invite("bob@example.com")
    B = ListEngine.open(ba, A.folder, bm, ops.TASKS_APP, now=now)
    A.sync()
    A.admit_pending()
    B.sync()
    A.transact(lambda d: ops.create_task(d, "Written in v2 by alice (Python)", task_id="T-V2A"))
    B.transact(lambda d: ops.create_task(d, "Written in v2 by bob (Python)", task_id="T-V2B"))
    A.invite("carol@example.com")
    ListEngine.open(ca, A.folder, cm, ops.TASKS_APP, now=now)
    A.sync()
    B.sync()
    A2 = ListEngine.open(aa, A.folder, am, ops.TASKS_APP, now=now, auto_upgrade=True)
    B2 = ListEngine.open(ba, A.folder, bm, ops.TASKS_APP, now=now)
    B2.transact(lambda d: ops.create_task(d, "Written in v3 by bob (Python)", task_id="T-V3B"))
    B2.invite("carol@example.com")
    report = A2.sync()
    B2.sync()
    assert A2.state_json() == B2.state_json()
    assert report.format == 3 and report.issues == []
    write_expected(lists, name, A2, report, actors, ops.TASKS_APP)


def main() -> None:
    lists = ROOT / "lists"
    lists.mkdir(parents=True, exist_ok=True)
    tasks_list(lists)
    kv_list(lists)
    upgraded_list(lists)
    print("vectors written to", ROOT)


if __name__ == "__main__":
    main()
