"""Request budget of the agent on a realistic Drive list (fake Drive), so that `agent join`, `strandbox-tasks --drive`
and the MCP tools cannot slow down again unnoticed. Measured with tests/drive_bench.py (numbers in the commit that
added this test): before, 18 / 14 / 14 / 10 requests, all sequential; now see the budgets below."""

import pytest
from drive_bench import World
from fake_gdrive import FOLDER, FakeDrive

from strandbox.engine import ListEngine
from strandbox.storage import MemoryStore
from strandbox.storage_gdrive import GDriveAdapter
from strandbox_tasks import TASKS_APP
from strandbox_tasks.api import TaskList


@pytest.fixture
def w(tmp_path):
    return World(tmp_path / "agent-home", latency=0.02)  # 20 ms per request, so that parallel requests overlap


def test_agent_request_budget(w):
    join = w.join()
    assert join["result"] is False  # pending admission
    # 4 listing rounds (the first one also checks the folder), every file in one parallel batch with list.json and the
    # account, then the member document: generateIds, upload, read-after-write check; no second listing
    assert join["drive"] <= 15, join["kinds"]
    assert join["worker"] == 1 and join["max_in_flight"] > 1
    w.admit()
    first = w.list()  # new key files and their directories since the join
    assert first["result"] == 30 and first["drive"] <= 4, first["kinds"]
    again = w.list()  # a new process: list.json, files and directory ids come from the agent home
    assert again["result"] == 30 and again["drive"] <= 2 and again["worker"] == 1, again["kinds"]
    mcp1, mcp2 = w.mcp_list_tasks()
    assert mcp1["result"] == 30 and mcp1["drive"] <= 2
    assert mcp2["result"] == 30 and mcp2["drive"] <= 2 and mcp2["worker"] == 0  # the token is reused in the process


def test_cached_runs_still_see_every_change_and_keep_no_plaintext(w):
    w.join()
    w.admit()
    assert w.list()["result"] == 30
    TaskList(w.owner).create("Late task", notes="written after the cache")
    TaskList(w.bob).done(next(iter(TaskList(w.bob).tasks())))
    r = w.list()
    assert r["result"] == 31
    assert r["drive"] <= 5, r["kinds"]  # listing + the two changed log files
    for p in w.home.rglob("*"):
        if p.is_file():
            data = p.read_bytes()
            for plain in (b"Late task", b"written after", b"Task 1", b"note 1", b"Home"):
                assert plain not in data, (p, plain)


def test_seeded_directories_that_left_the_list_are_ignored():
    """A directory id kept from an earlier run (`seed_dirs`) that was moved out of the list no longer counts."""
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    A = GDriveAdapter(lambda _r: alice.token, transport=d.transport)
    folder = A.create_folder("x")
    A.write(folder, "log/d_a.jsonl", b"line\n", create_only=True)
    outside = d.put(alice, "root", "elsewhere", b"", FOLDER)
    d.put(alice, outside.id, "d_evil.jsonl", b"not in the list\n")
    B = GDriveAdapter(lambda _r: alice.token, transport=d.transport)
    B.seed_dirs(folder, {"log": [outside.id], "members": ["no-such-id"]})
    assert [m.path for m in B.list(folder, "")] == ["log/d_a.jsonl"]
    assert outside.id not in B.known_dirs(folder).get("log", [])


def test_engine_downloads_in_parallel_and_caches_files_by_rev(w):
    """The engine reads each changed file once, several at a time, and keeps the storage bytes under fc/."""
    store = MemoryStore()
    token = w.drive.account("bob@example.com").token
    adapter = GDriveAdapter(lambda _r: token, transport=w.drive_meter)
    w.drive_meter.reset()
    e = ListEngine.open(adapter, w.bob.folder, w.bob.me, TASKS_APP, store=store)
    assert w.drive_meter.max_in_flight > 1
    assert store.get("cache/list.json") is not None and store.keys("fc/log/")
    n = w.drive_meter.count
    w.drive_meter.reset()
    e2 = ListEngine.open(adapter, w.bob.folder, w.bob.me, TASKS_APP, store=store)
    assert w.drive_meter.count <= 2 < n  # the listing only: nothing changed
    assert e2.state_json() == e.state_json()
