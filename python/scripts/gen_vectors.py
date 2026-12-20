"""Generates the vectors written by Python: lists/py-written/, lists/kv-py-written/ and age_py_to_ts.json.

Usage: cd python && uv run python scripts/gen_vectors.py   (re-run only when the format changes)
"""

import json
import shutil
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pyrage

from strandbox.encoding import b64
from strandbox.engine import ListEngine, Me
from strandbox.keys import generate_device, generate_identity
from strandbox.storage import LocalDirAdapter
from strandbox.ydoc import set_settings
from strandbox_tasks import doc as ops

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
from kvnotes import KV_APP, kv_append, kv_put, kv_remove  # noqa: E402

ROOT = Path(__file__).resolve().parents[2] / "test-vectors"
PROVIDER = "memory"  # same provider as the TS simulation, for interoperability
_t = [datetime(2026, 12, 19, 9, 0, 0, tzinfo=UTC)]


def now() -> str:
    _t[0] += timedelta(seconds=1)
    return _t[0].strftime("%Y-%m-%dT%H:%M:%SZ")


def secrets_of(list_id: str, people: dict, app) -> dict:
    return {
        "warning": "TEST KEYS ONLY — never reuse",
        "provider": PROVIDER,
        "app": {"id": app.id, "schema": app.schema},
        "list_id": list_id,
        "readers": ["alice", "bob"],
        "members": {
            n: {
                "member_id": me.identity.member_id,
                "age_identity": me.identity.age_identity,
                "ed25519_seed": b64(me.identity.ed_seed),
                "device_seed": b64(me.device.seed),
                **acct,
            }
            for n, (_, me, acct) in people.items()
        },
    }


def kv_list(lists: Path) -> None:
    """List of the second domain (kvnotes), written by Python."""
    target = lists / "kv-py-written"
    shutil.rmtree(target, ignore_errors=True)
    people = {}
    for n in ("alice", "bob"):
        acct = {"accountId": f"acct-{n}", "email": f"{n}@example.com"}
        adapter = LocalDirAdapter(PROVIDER, acct["accountId"], acct["email"], base=lists)
        people[n] = (adapter, Me(generate_identity(), generate_device()), acct)
    (aa, am, _), (ba, bm, _) = people.values()
    A = ListEngine.create(aa, am, KV_APP, "kv-py-written", now=now)
    (target / ".meta" / "accounts.json").write_text(
        json.dumps({a["email"]: a["accountId"] for _, _, a in people.values()}, indent=1, sort_keys=True)
    )
    A.transact(lambda d: kv_put(d, "wifi", "guests ☕"))
    A.transact(lambda d: kv_append(d, "created by alice (Python)"))
    A.invite("bob@example.com")
    B = ListEngine.open(ba, aa.folder(target), bm, KV_APP, now=now)
    A.sync()
    A.admit_pending()
    B.sync()
    B.transact(lambda d: kv_put(d, "gate-code", "ask ☎"))
    B.transact(lambda d: kv_append(d, "bob was here"))
    A.transact(lambda d: kv_put(d, "temp", "x"))
    A.sync()
    A.transact(lambda d: kv_remove(d, "temp"))
    B.sync()
    assert A.state_json() == B.state_json()
    (lists / "kv-py-written.expected-state.json").write_text(A.state_json() + "\n")
    (lists / "kv-py-written.secrets.json").write_text(
        json.dumps(secrets_of(A.list_id, people, KV_APP), indent=1, ensure_ascii=False) + "\n"
    )


def main() -> None:
    lists = ROOT / "lists"
    target = lists / "py-written"
    shutil.rmtree(target, ignore_errors=True)
    people = {}
    for n in ("alice", "bob", "carol"):
        acct = {"accountId": f"acct-{n}", "email": f"{n}@example.com"}
        people[n] = (
            LocalDirAdapter(PROVIDER, acct["accountId"], acct["email"], base=lists),
            Me(generate_identity(), generate_device()),
            acct,
        )
    (aa, am, _), (ba, bm, _), (ca, cm, _) = people.values()
    A = ListEngine.create(aa, am, ops.TASKS_APP, "py-written", now=now)
    (target / ".meta" / "accounts.json").write_text(
        json.dumps({a["email"]: a["accountId"] for _, _, a in people.values()}, indent=1, sort_keys=True)
    )
    A.transact(lambda d: set_settings(d, {"name": "Home 🏠"}))
    A.transact(lambda d: ops.create_task(d, "Fix the leak", priority=3, labels=["roof"], task_id="T-LEAK"))
    A.transact(lambda d: ops.create_task(d, "Mow the lawn", due="2027-04-01", task_id="T-MOW"))
    A.invite("bob@example.com")
    A.invite("carol@example.com")
    folder = aa.folder(target)
    B = ListEngine.open(ba, folder, bm, ops.TASKS_APP, now=now)
    A.sync()
    A.admit_pending()
    C = ListEngine.open(ca, folder, cm, ops.TASKS_APP, now=now)
    B.sync()
    B.admit_pending()
    C.sync()
    C.transact(lambda d: ops.set_field(d, "T-LEAK", "notes", "check with the insurer — file no. 42"))
    B.sync()
    B.transact(lambda d: ops.done(d, "T-MOW"))
    B.transact(
        lambda d: ops.create_task(d, "Buy light bulbs", labels=["groceries", "home"], task_id="T-BULB")
    )
    A.sync()
    A.transact(lambda d: ops.delete(d, "T-BULB"))
    A.remove(cm.identity.member_id)
    B.sync()
    B.transact(lambda d: ops.create_task(d, "After removal (Python)", parent="T-LEAK", task_id="T-AFTER"))
    A.sync()
    assert A.state_json() == B.state_json()
    (lists / "py-written.expected-state.json").write_text(A.state_json() + "\n")
    secrets = secrets_of(A.list_id, people, ops.TASKS_APP)
    (lists / "py-written.secrets.json").write_text(json.dumps(secrets, indent=1, ensure_ascii=False) + "\n")

    kv_list(lists)

    ident = pyrage.x25519.Identity.generate()
    plain = "dummy list key — Python → TS vector".encode()
    ct = pyrage.encrypt(plain, [ident.to_public()])
    (ROOT / "age_py_to_ts.json").write_text(
        json.dumps(
            {
                "warning": "TEST KEYS ONLY — never reuse",
                "identity": str(ident),
                "recipient": str(ident.to_public()),
                "ciphertext_b64": b64(ct),
                "plaintext_b64": b64(plain),
            },
            indent=1,
            ensure_ascii=False,
        )
        + "\n"
    )
    print("vectors written to", ROOT)


if __name__ == "__main__":
    main()
