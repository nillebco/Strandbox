"""Shared by the agent tests: a mocked Worker refresh endpoint and a Drive list owned by Alice with the agent invited."""

import json
import os

import pytest
from fake_gdrive import FakeDrive

from strandbox.agent_secret import encode_agent_secret, generate_agent_secret
from strandbox.engine import ListEngine, Me
from strandbox.keys import fingerprint, generate_device, generate_identity
from strandbox.storage_gdrive import GDriveAdapter, HttpResponse
from strandbox_tasks import TASKS_APP
from strandbox_tasks import agent as agent_mod
from strandbox_tasks.api import TaskList

REFRESH = "1//agent-refresh-token"


class FakeWorker:
    """The Worker's /api/google/refresh as an agent sees it (apps/worker, proposal 0007 § 2)."""

    def __init__(self, access_token: str, expires_in: int = 3599, scope: str = "https://www.googleapis.com/auth/drive"):
        self.access_token = access_token
        self.expires_in = expires_in
        self.scope = scope
        self.calls: list[tuple[str, dict[str, str], dict]] = []
        self.answer: tuple[int, dict] | None = None

    def __call__(self, method, url, headers, body):
        req = json.loads(body)
        self.calls.append((url, headers, req))
        if method != "POST" or "Origin" in headers or headers.get("X-Strandbox-Client") != "agent":
            return HttpResponse(403, b'{"error":"origin_not_allowed"}')
        if headers.get("X-Requested-With") != "XmlHttpRequest" or headers.get("Content-Type") != "application/json":
            return HttpResponse(403, b'{"error":"missing_header"}')
        if self.answer:
            return HttpResponse(self.answer[0], json.dumps(self.answer[1]).encode())
        if url.endswith("/api/google/revoke"):
            return HttpResponse(200, b'{"revoked":true}')
        if req.get("refresh_token") != REFRESH:
            return HttpResponse(400, b'{"error":"invalid_grant"}')
        return HttpResponse(
            200,
            json.dumps(
                {"access_token": self.access_token, "expires_in": self.expires_in, "scope": self.scope}
            ).encode(),
        )


@pytest.fixture
def world(tmp_path, monkeypatch):
    """A fake Drive with an owner (Alice, attestation on, like a TS owner with the option) and the agent's env."""
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    agent_acct = d.add_account("agent@example.com")
    worker = FakeWorker(agent_acct.token)
    secret = generate_agent_secret()
    env = {
        "STRANDBOX_AGENT_KEY": encode_agent_secret(secret),
        "STRANDBOX_GOOGLE_REFRESH": REFRESH,
        "STRANDBOX_HOME": str(tmp_path / "agent-home"),
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    real = agent_mod.Agent.from_env.__func__

    def from_env(cls, env=os.environ, drive_transport=None, worker_transport=None):
        return real(cls, env, drive_transport=d.transport, worker_transport=worker)

    monkeypatch.setattr(agent_mod.Agent, "from_env", classmethod(from_env))
    owner_me = Me(generate_identity(), generate_device())
    owner = ListEngine.create(
        GDriveAdapter(lambda _r: alice.token, transport=d.transport, attestation=True), owner_me, TASKS_APP, "Home"
    )
    milk = TaskList(owner).create("Milk", notes="semi-skimmed")
    owner.invite("agent@example.com")

    class W:
        pass

    w = W()
    w.drive, w.owner, w.milk, w.secret, w.home, w.worker = d, owner, milk, secret, tmp_path / "agent-home", worker
    return w


def words(secret) -> str:
    return " ".join(fingerprint(secret.identity.ed_pub, secret.identity.age_recipient))
