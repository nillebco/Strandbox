"""`strandbox agent setup`: one command, idempotent, secrets only through pass-cli's stdin (proposal 0007)."""

import json
import os
import stat
import sys

import pytest
from agent_world import REFRESH, FakeWorker
from fake_gdrive import FakeDrive
from typer.testing import CliRunner

from strandbox.agent_secret import PREFIX, decode_agent_secret
from strandbox.engine import ListEngine, Me
from strandbox.google_auth import SCOPE_DRIVE_FILE, WorkerTokenProvider
from strandbox.keys import generate_device, generate_identity
from strandbox.storage_gdrive import GDriveAdapter
from strandbox_tasks import TASKS_APP, agent_cli

runner = CliRunner()

FAKE_PASS = r"""
import json, os, sys
db_path, log_path = os.environ["FAKE_PASS_DB"], os.environ["FAKE_PASS_LOG"]
db = json.load(open(db_path)) if os.path.exists(db_path) else {}
args = sys.argv[1:]
open(log_path, "a").write(json.dumps(args) + "\n")
opt = lambda name: args[args.index(name) + 1]
if args[:3] == ["item", "create", "note"]:
    tpl = json.loads(sys.stdin.read())
    db[opt("--vault-name") + "/" + tpl["title"]] = tpl["note"]
elif args[:2] == ["item", "view"]:
    key = opt("--vault-name") + "/" + opt("--item-title")
    if key not in db:
        print("Error: item not found", file=sys.stderr); sys.exit(1)
    print(db[key])
elif args[:2] == ["item", "trash"]:
    db.pop(opt("--vault-name") + "/" + opt("--item-title"), None)
json.dump(db, open(db_path, "w"))
"""

FAKE_CLAUDE = r"""
import json, os, sys
reg = os.environ["FAKE_CLAUDE_REG"]
args = sys.argv[1:]
if args[:2] == ["mcp", "get"]:
    sys.exit(0 if os.path.exists(reg) else 1)
if args[:2] == ["mcp", "add"]:
    json.dump(args, open(reg, "w"))
"""


def tool(dir_, name, body):
    p = dir_ / name
    p.write_text(f"#!{sys.executable}\n{body}")
    p.chmod(p.stat().st_mode | stat.S_IEXEC)


@pytest.fixture
def tools(tmp_path, monkeypatch):
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    tool(bin_, "pass-cli", FAKE_PASS)
    tool(bin_, "claude", FAKE_CLAUDE)
    monkeypatch.setenv("PATH", f"{bin_}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_PASS_DB", str(tmp_path / "pass.json"))
    monkeypatch.setenv("FAKE_PASS_LOG", str(tmp_path / "pass.log"))
    monkeypatch.setenv("FAKE_CLAUDE_REG", str(tmp_path / "claude.json"))
    monkeypatch.setenv("STRANDBOX_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(agent_cli.webbrowser, "open", lambda _u: None)
    return tmp_path


def google(monkeypatch, d, token, scope=None):
    worker = FakeWorker(token, **({"scope": scope} if scope else {}))
    monkeypatch.setattr(agent_cli, "_tokens", lambda tok, api: WorkerTokenProvider(tok, api, transport=worker))
    monkeypatch.setattr(agent_cli, "_adapter", lambda tokens: GDriveAdapter(tokens, transport=d.transport))


def test_setup_dedicated_then_rerun_reuses_everything(tools, monkeypatch):
    d = FakeDrive()
    agent = d.add_account("agent@example.com")
    google(monkeypatch, d, agent.token)
    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: REFRESH)
    fnox = tools / "cfg" / "fnox.toml"
    r = runner.invoke(
        agent_cli.app, ["agent", "setup", "--pass-vault", "agents", "--fnox-file", str(fnox)], input="y\n"
    )
    assert r.exit_code == 0, r.output
    db = json.loads((tools / "pass.json").read_text())
    key = decode_agent_secret(db["agents/Strandbox agent key"])
    assert db["agents/Strandbox agent Google refresh token"] == REFRESH
    # no secret in any pass-cli argv nor in the output
    log = (tools / "pass.log").read_text()
    assert REFRESH not in log and PREFIX not in log and REFRESH not in r.output and PREFIX not in r.output
    text = fnox.read_text()
    assert 'STRANDBOX_AGENT_KEY = { value = "pass://agents/Strandbox agent key/note" }' in text
    assert 'vault = "agents"' in text
    reg = json.loads((tools / "claude.json").read_text())
    assert reg[:4] == ["mcp", "add", "strandbox", "--"] and reg[4:8] == ["fnox", "-c", str(fnox), "exec"]
    assert reg[-1].endswith("strandbox-mcp")
    assert "invite" in r.output and "agent@example.com" in r.output and "strandbox agent join" in r.output

    def no_prompt(_p):
        raise AssertionError("asked for a token again")

    monkeypatch.setattr(agent_cli.getpass, "getpass", no_prompt)
    r2 = runner.invoke(agent_cli.app, ["agent", "setup", "--pass-vault", "agents", "--fnox-file", str(fnox)])
    assert r2.exit_code == 0, r2.output
    assert f"Agent key: reused (member {key.identity.member_id})" in r2.output
    assert "Google sign-in: reused (agent@example.com)" in r2.output
    assert "already declares both secrets" in r2.output and "already registered" in r2.output

    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: REFRESH)
    r3 = runner.invoke(agent_cli.app, ["agent", "setup", "--pass-vault", "agents", "--fnox-file", str(fnox), "--force"])
    assert r3.exit_code == 0, r3.output
    db = json.loads((tools / "pass.json").read_text())
    assert decode_agent_secret(db["agents/Strandbox agent key"]).identity.member_id != key.identity.member_id


def test_setup_prints_the_lines_when_fnox_toml_exists(tools, monkeypatch):
    d = FakeDrive()
    google(monkeypatch, d, d.add_account("agent@example.com").token)
    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: REFRESH)
    fnox = tools / "fnox.toml"
    fnox.write_text("[secrets]\nOTHER = { value = 'x' }\n")
    r = runner.invoke(agent_cli.app, ["agent", "setup", "--pass-vault", "v", "--fnox-file", str(fnox)], input="n\n")
    assert r.exit_code == 0, r.output
    assert fnox.read_text() == "[secrets]\nOTHER = { value = 'x' }\n"
    assert "add these lines" in r.output and "STRANDBOX_GOOGLE_REFRESH = " in r.output
    assert not (tools / "claude.json").exists()


def test_setup_refuses_a_token_of_the_wrong_mode(tools, monkeypatch):
    d = FakeDrive()
    google(monkeypatch, d, d.add_account("me@example.com").token)  # full drive scope
    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: REFRESH)
    r = runner.invoke(
        agent_cli.app,
        ["agent", "setup", "--pass-vault", "v", "--google-account", "own", "--fnox-file", str(tools / "f.toml")],
    )
    flat = " ".join(r.output.replace("│", " ").split())
    assert r.exit_code != 0 and "limited to chosen folders" in flat


def test_setup_own_account_joins_the_lists_it_can_see(tools, monkeypatch):
    d = FakeDrive()
    me = d.add_account("me@example.com")
    owner = ListEngine.create(
        GDriveAdapter(lambda _r: me.token, transport=d.transport),
        Me(generate_identity(), generate_device()),
        TASKS_APP,
        "Home",
    )
    d.add_drive_file_token(me, "limited-token")
    google(monkeypatch, d, "limited-token", scope=SCOPE_DRIVE_FILE)
    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: REFRESH)
    r = runner.invoke(
        agent_cli.app,
        ["agent", "setup", "--pass-vault", "v", "--google-account", "own", "--fnox-file", str(tools / "f.toml")],
        input="n\n",
    )
    assert r.exit_code == 0, r.output
    assert f"waiting: https://drive.google.com/drive/folders/{owner.folder.id}" in r.output
    assert "Admit my agent" in r.output and "Nothing to invite" in r.output
    assert [p.reason for p in owner.sync().pending] == ["no valid invitation for this email"]
