"""The kernel is generic: same engine, a non-task schema (kvnotes), plus AppSpec validation."""

import json

import pytest
from kvnotes import KV_APP, kv_append, kv_put, kv_remove

from strandbox.engine import ListEngine, Me
from strandbox.keys import generate_device, generate_identity
from strandbox.members import UnsupportedAppError
from strandbox.storage import LocalDirAdapter
from strandbox.ydoc import AppSpec
from strandbox_tasks.doc import TASKS_APP


def actor(tmp_path, name):
    adapter = LocalDirAdapter("local", f"acct-{name}", f"{name}@example.com", base=tmp_path)
    return adapter, Me(generate_identity(), generate_device())


def test_kv_domain_on_the_same_kernel(tmp_path):
    (aa, am), (ba, bm) = actor(tmp_path, "alice"), actor(tmp_path, "bob")
    A = ListEngine.create(aa, am, KV_APP, "notebook")
    (tmp_path / "notebook" / ".meta" / "accounts.json").write_text(
        json.dumps({"bob@example.com": "acct-bob"})
    )
    assert json.loads((tmp_path / "notebook" / "list.json").read_text())["app"] == {
        "id": "kvnotes",
        "schema": 1,
    }
    A.transact(lambda d: kv_put(d, "wifi", "guests"))
    A.invite("bob@example.com")
    B = ListEngine.open(ba, A.folder, bm, KV_APP)
    A.sync()
    assert A.admit_pending() == [bm.identity.member_id]
    B.sync()
    B.transact(lambda d: kv_append(d, "bob was here"))
    A.transact(lambda d: kv_put(d, "tmp", "x"))
    A.transact(lambda d: kv_remove(d, "tmp"))
    assert not A.transact(lambda d: kv_remove(d, "tmp"))  # empty transaction
    A.sync()
    B.sync()
    assert A.state_json() == B.state_json()
    assert A.state()["entries"] == {"wifi": "guests"} and A.state()["journal"] == ["bob was here"]
    assert "tasks" not in A.state()
    with pytest.raises(UnsupportedAppError):
        ListEngine.open(aa, A.folder, am, TASKS_APP)


def test_app_spec_validation():
    for bad in (
        ("Tasks", 1, {}),
        ("tasks", 0, {}),
        ("tasks", 1, {"settings": "map"}),
        ("t", 1, {"x": "set"}),
    ):
        with pytest.raises(ValueError):
            AppSpec(*bad)
