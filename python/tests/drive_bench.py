"""Request counts and simulated latency of the agent on a realistic Drive list (fake Drive). Test helper and script.

    cd python && uv run python tests/drive_bench.py [latency_ms]

The list: an owner (Alice) and one member (Bob), ~30 tasks with edits, both members' log and membership files, made
in format v2 and upgraded to v3 (so an archive exists), and the agent invited. Scenarios, each in a fresh "process"
(new Agent, new token provider) on the same agent home, like separate CLI runs:

- `join`  : `strandbox agent join <folder>` (first open, writes the agent's member document);
- `list`  : `strandbox-tasks --drive <folder> list` once the agent is admitted;
- `mcp`   : the MCP `list_tasks` tool, twice in one server process (the second call reuses the process).
"""

from __future__ import annotations

import os
import sys
import tempfile
import threading
import time
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).parent))

from agent_world import REFRESH, FakeWorker  # noqa: E402
from fake_gdrive import FakeDrive  # noqa: E402

from strandbox.agent_secret import encode_agent_secret, generate_agent_secret  # noqa: E402
from strandbox.engine import ListEngine, Me  # noqa: E402
from strandbox.keys import generate_device, generate_identity  # noqa: E402
from strandbox.storage_gdrive import GDriveAdapter, HttpResponse  # noqa: E402
from strandbox_tasks import TASKS_APP  # noqa: E402
from strandbox_tasks import agent as agent_mod  # noqa: E402
from strandbox_tasks.api import TaskList  # noqa: E402


class Meter:
    """Wraps a transport: counts requests, sleeps `latency` seconds per request (outside any lock), tracks the
    largest number of requests in flight at once."""

    def __init__(self, transport: Any, latency: float = 0.0):
        self.transport = transport
        self.latency = latency
        self.count = 0
        self.kinds: Counter[str] = Counter()
        self.in_flight = 0
        self.max_in_flight = 0
        self._lock = threading.Lock()

    def reset(self) -> None:
        with self._lock:
            self.count = 0
            self.kinds = Counter()
            self.max_in_flight = 0

    def __call__(self, method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
        with self._lock:
            self.count += 1
            self.kinds[f"{method} {url.split('?')[0].rsplit('/v3/', 1)[-1].split('/')[0]}"] += 1
            self.in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            if self.latency:
                time.sleep(self.latency)
            return self.transport(method, url, headers, body)
        finally:
            with self._lock:
                self.in_flight -= 1


class World:
    def __init__(self, home: Path, latency: float = 0.0, tasks: int = 30):
        self.drive = d = FakeDrive()
        alice = d.add_account("alice@example.com")
        bob = d.add_account("bob@example.com")
        self.agent_acct = d.add_account("agent@example.com")
        self.drive_meter = Meter(d.transport, latency)
        self.worker = FakeWorker(self.agent_acct.token)
        self.worker_meter = Meter(self.worker, latency)
        self.secret = generate_agent_secret()
        self.home = home
        self.env = {
            "STRANDBOX_AGENT_KEY": encode_agent_secret(self.secret),
            "STRANDBOX_GOOGLE_REFRESH": REFRESH,
            "STRANDBOX_HOME": str(home),
        }

        def gd(acct: Any) -> GDriveAdapter:
            return GDriveAdapter(lambda _r: acct.token, transport=d.transport, attestation=True)

        self.owner = ListEngine.create(
            gd(alice), Me(generate_identity(), generate_device()), TASKS_APP, "Home", create_version=2
        )
        tl = TaskList(self.owner)
        ids = [tl.create(f"Task {i}", notes=f"note {i}") for i in range(tasks // 2)]
        self.owner.invite("bob@example.com")
        bob_e = ListEngine.open(gd(bob), self.owner.folder, Me(generate_identity(), generate_device()), TASKS_APP)
        self.owner.sync()
        self.owner.admit_pending()
        bob_e.sync()
        btl = TaskList(bob_e)
        ids += [btl.create(f"Bob task {i}", priority=2) for i in range(tasks - tasks // 2)]
        for tid in ids[:6]:
            btl.done(tid)
        self.owner.sync()
        for tid in ids[6:12]:
            tl.set(tid, "title", f"Edited {tid[:4]}")
        self.owner.upgrade()  # v2 → v3: archives the plaintext-bearing files
        self.owner.invite("agent@example.com")
        self.bob = bob_e

    @contextmanager
    def env_vars(self):
        old = {k: os.environ.get(k) for k in self.env}
        os.environ.update(self.env)
        try:
            yield
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def new_agent(self) -> agent_mod.Agent:
        """A fresh process: new token provider, new adapter, same home."""
        return agent_mod.Agent.from_env(self.env, drive_transport=self.drive_meter, worker_transport=self.worker_meter)

    def measure(self, fn: Any) -> dict[str, Any]:
        self.drive_meter.reset()
        self.worker_meter.reset()
        t0 = time.perf_counter()
        out = fn()
        return {
            "drive": self.drive_meter.count,
            "worker": self.worker_meter.count,
            "seconds": round(time.perf_counter() - t0, 2),
            "max_in_flight": self.drive_meter.max_in_flight,
            "kinds": dict(self.drive_meter.kinds),
            "result": out,
        }

    # ---------------------------------------------------------------- scenarios

    def join(self) -> dict[str, Any]:
        def go():
            a = self.new_agent()
            with a.lock():
                e = a.open(self.owner.folder.id)
                a.remember(e.folder.id, e.list_id)
            return e.has_key()

        return self.measure(go)

    def admit(self) -> None:
        self.owner.sync()
        self.owner.admit_pending()

    def list(self) -> dict[str, Any]:
        def go():
            a = self.new_agent()
            with a.lock():
                e = a.open(self.owner.folder.id)
                return len(TaskList(e).tasks())

        return self.measure(go)

    def mcp_list_tasks(self, calls: int = 2) -> list[dict[str, Any]]:
        import anyio
        from mcp import Client

        from strandbox_tasks.mcp_server import build_server

        server = build_server(self.new_agent)

        def call() -> int:
            async def go():
                async with Client(server) as c:
                    return await c.call_tool("list_tasks", {"list": self.owner.folder.id})

            r = anyio.run(go)
            assert not r.is_error, r.content
            return len(r.structured_content["tasks"])

        return [self.measure(call) for _ in range(calls)]


def run(latency_ms: float = 150.0) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmp:
        w = World(Path(tmp) / "agent-home", latency=latency_ms / 1000)
        out: dict[str, Any] = {"join": w.join()}
        w.admit()
        out["list"] = w.list()
        out["list (again)"] = w.list()
        out["mcp list_tasks"], out["mcp list_tasks (same process)"] = w.mcp_list_tasks()
        return out


if __name__ == "__main__":
    ms = float(sys.argv[1]) if len(sys.argv) > 1 else 150.0
    for name, r in run(ms).items():
        print(
            f"{name:32} drive={r['drive']:4} worker={r['worker']} time={r['seconds']:6.2f}s "
            f"in_flight≤{r['max_in_flight']} result={r['result']}"
        )
        print(f"{'':32} {r['kinds']}")
