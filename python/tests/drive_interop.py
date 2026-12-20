"""One step of the Python agent on a fake Drive state shared with TypeScript (JSON dump of the two fakes).

Run by packages/storage-gdrive/test/python-interop.test.ts:

    python tests/drive_interop.py init
    python tests/drive_interop.py join|tasks|add TITLE|done ID   (env: DUMP, FOLDER, STRANDBOX_AGENT_KEY, STRANDBOX_HOME)

The Worker is mocked: it hands out the fake Drive token of the agent's account. Test keys only.
"""

import json
import os
import sys
from pathlib import Path

from fake_gdrive import FakeDrive

from strandbox.agent_secret import encode_agent_secret, generate_agent_secret
from strandbox.storage_gdrive import HttpResponse
from strandbox_tasks.agent import Agent
from strandbox_tasks.api import TaskList

AGENT_EMAIL = "agent@example.com"


def main(argv: list[str]) -> None:
    step = argv[0]
    if step == "init":
        s = generate_agent_secret()
        print(json.dumps({"secret": encode_agent_secret(s), "member_id": s.identity.member_id}))
        return
    dump = Path(os.environ["DUMP"])
    drive = FakeDrive.load(json.loads(dump.read_text()))
    token = drive.account(AGENT_EMAIL).token

    def worker(method, url, headers, body):
        assert "Origin" not in headers and headers["X-Strandbox-Client"] == "agent"
        return HttpResponse(200, json.dumps({"access_token": token, "expires_in": 3599}).encode())

    env = {**os.environ, "STRANDBOX_GOOGLE_REFRESH": "1//test"}
    agent = Agent.from_env(env, drive_transport=drive.transport, worker_transport=worker)
    with agent.lock():
        e = agent.open(os.environ["FOLDER"])
        out: object
        if step == "join":
            out = {"has_key": e.has_key()}
        elif step == "tasks":
            out = {tid: {"title": t["title"], "done": t["done"]} for tid, t in TaskList(e).tasks().items()}
        elif step == "add":
            out = TaskList(e).create(argv[1])
        elif step == "done":
            TaskList(e).done(argv[1])
            out = None
        else:
            raise SystemExit(f"unknown step {step}")
        out = {"result": out, "issues": [i.as_dict() for i in e.report().issues]}
    dump.write_text(json.dumps(drive.dump()))
    print(json.dumps(out))


if __name__ == "__main__":
    main(sys.argv[1:])
