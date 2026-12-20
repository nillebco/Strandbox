"""The headless agent (docs/proposals/0007): agent secret, Google tokens through the Worker (mocked), joining a
Drive list and being admitted, the `strandbox` and `strandbox-tasks --drive` commands, the MCP tools."""

import json
import os
import stat
import sys

import pytest
from agent_world import REFRESH, FakeWorker, words
from fake_gdrive import FakeDrive
from typer.testing import CliRunner

from strandbox.agent_secret import (
    PREFIX,
    AgentSecretError,
    decode_agent_secret,
    encode_agent_secret,
    generate_agent_secret,
)
from strandbox.engine import ListEngine, Me
from strandbox.google_auth import GoogleAuthError, WorkerTokenProvider, check_api
from strandbox.keys import generate_device, generate_identity
from strandbox.storage_gdrive import GDriveAdapter
from strandbox_tasks import TASKS_APP, agent_cli, cli
from strandbox_tasks import agent as agent_mod
from strandbox_tasks.api import TaskList

# ------------------------------------------------------------------ agent secret


def test_agent_secret_round_trip_and_no_secret_in_repr():
    s = generate_agent_secret()
    text = encode_agent_secret(s)
    assert text.startswith(PREFIX) and "\n" not in text and len(text) < 400
    back = decode_agent_secret(f"  {text}\n")
    assert back.identity.member_id == s.identity.member_id
    assert back.device.device_id == s.device.device_id
    assert back.identity.age_identity == s.identity.age_identity
    assert s.identity.age_identity not in repr(back) and text not in str(back)


@pytest.mark.parametrize(
    "mangle",
    [
        lambda t: "",
        lambda t: t.replace(PREFIX, "sbagent2_"),
        lambda t: t[:-10],
        lambda t: PREFIX + "!!!",
        lambda t: PREFIX + "eyJ2IjoxfQ",  # {"v":1}
    ],
)
def test_agent_secret_refuses_damaged_input_without_echoing_it(mangle):
    text = encode_agent_secret(generate_agent_secret())
    bad = mangle(text)
    with pytest.raises(AgentSecretError) as e:
        decode_agent_secret(bad)
    assert len(bad) <= 20 or bad[12:] not in str(e.value)
    assert e.value.__cause__ is None


# ------------------------------------------------------------------ Google tokens through the Worker (mocked)


def test_refreshes_through_the_worker_as_a_non_browser_client_and_caches_the_token():
    w = FakeWorker("ya29.one")
    now = [1000.0]
    p = WorkerTokenProvider(REFRESH, "https://strandbox.app", transport=w, clock=lambda: now[0])
    assert p(False) == "ya29.one"
    assert p(False) == "ya29.one"
    assert len(w.calls) == 1
    url, headers, body = w.calls[0]
    assert url == "https://strandbox.app/api/google/refresh"
    assert body == {"refresh_token": REFRESH}
    assert "Origin" not in headers and headers["X-Strandbox-Client"] == "agent"
    now[0] += 3599 - 59  # renewed a minute early
    w.access_token = "ya29.two"
    assert p(False) == "ya29.two"
    w.access_token = "ya29.three"
    assert p(True) == "ya29.three"  # after a 401 from Drive
    assert len(w.calls) == 3
    assert REFRESH not in repr(p)


def test_a_refused_refresh_token_says_to_log_in_again_and_never_shows_the_token():
    w = FakeWorker("x")
    p = WorkerTokenProvider("1//revoked", transport=w)
    with pytest.raises(GoogleAuthError) as e:
        p(False)
    assert e.value.permanent and "strandbox login" in str(e.value) and "1//revoked" not in str(e.value)
    w.answer = (403, {"error": "origin_not_allowed"})
    with pytest.raises(GoogleAuthError, match="agent clients"):
        WorkerTokenProvider(REFRESH, transport=w)(False)
    w.answer = (502, {"error": "upstream_unavailable"})
    with pytest.raises(GoogleAuthError) as e2:
        WorkerTokenProvider(REFRESH, transport=w)(False)
    assert not e2.value.permanent

    def down(*_a):
        raise OSError("down")

    with pytest.raises(GoogleAuthError, match="cannot reach"):
        WorkerTokenProvider(REFRESH, transport=down)(False)


def test_the_refresh_token_only_goes_to_https_or_localhost():
    assert check_api("https://strandbox.app/") == "https://strandbox.app"
    assert check_api("http://localhost:8787") == "http://localhost:8787"
    for bad in ["http://strandbox.app", "ftp://x", "https://strandbox.app/api", "strandbox.app"]:
        with pytest.raises(GoogleAuthError):
            check_api(bad)
    with pytest.raises(GoogleAuthError):
        WorkerTokenProvider("", transport=FakeWorker("x"))


def test_drive_401_asks_the_worker_for_a_new_token_once():
    d = FakeDrive()
    agent = d.add_account("agent@example.com")
    w = FakeWorker("stale")
    p = WorkerTokenProvider(REFRESH, transport=w)
    p(False)
    w.access_token = agent.token
    assert GDriveAdapter(p, transport=d.transport).account()["email"] == "agent@example.com"
    assert len(w.calls) == 2


# ------------------------------------------------------------------ the agent joins a Drive list


def test_agent_joins_and_is_admitted_with_attestation(world):
    a = agent_mod.Agent.from_env()
    with a.lock():
        e = a.open(world.owner.folder.id)
    assert not e.has_key()
    world.owner.sync()
    assert world.owner.admit_pending() == [world.secret.identity.member_id]
    with a.lock():
        e = a.open(world.owner.folder.id)
    assert e.has_key() and e.list_name() == "Home"
    assert [t["title"] for t in TaskList(e).tasks().values()] == ["Milk"]
    assert [r.folder_id for r in a.lists()] == [world.owner.folder.id]
    # nothing secret in the agent home
    key = encode_agent_secret(world.secret)
    for p in world.home.rglob("*"):
        if p.is_file():
            data = p.read_bytes()
            assert key.encode() not in data and REFRESH.encode() not in data and b"Milk" not in data


def test_agent_can_be_admitted_by_fingerprint_without_attestation(world):
    alice = world.drive.account("alice@example.com")
    owner = ListEngine.open(
        GDriveAdapter(lambda _r: alice.token, transport=world.drive.transport, attestation=False),
        world.owner.folder,
        world.owner.me,
        TASKS_APP,
    )
    a = agent_mod.Agent.from_env()
    with a.lock():
        a.open(world.owner.folder.id)
    owner.sync()
    assert [p.reason for p in owner.report().pending] == ["fingerprint confirmation required"]
    owner.admit(world.secret.identity.member_id, words(world.secret))
    with a.lock():
        assert a.open(world.owner.folder.id).has_key()


# ------------------------------------------------------------------ CLI

runner = CliRunner()


def test_agent_init_prints_the_secret_once_with_the_fnox_entry():
    r = runner.invoke(agent_cli.app, ["agent", "init"], env={"STRANDBOX_AGENT_KEY": ""})
    assert r.exit_code == 0, r.output
    lines = r.output.splitlines()
    secret_lines = [x for x in lines if x.startswith(PREFIX)]
    assert len(secret_lines) == 1
    s = decode_agent_secret(secret_lines[0])
    assert f"member id:   {s.identity.member_id}" in r.output
    assert 'STRANDBOX_AGENT_KEY = { value = "pass://<vault>/Strandbox agent key/note" }' in r.output
    assert words(s) in r.output


def test_agent_init_stores_the_secret_with_pass_cli_through_stdin(tmp_path, monkeypatch):
    seen = tmp_path / "seen.json"
    fake = tmp_path / "pass-cli"
    fake.write_text(
        f"#!{sys.executable}\nimport json, sys\n"
        f"json.dump({{'argv': sys.argv[1:], 'stdin': sys.stdin.read()}}, open({str(seen)!r}, 'w'))\n"
    )
    fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    r = runner.invoke(agent_cli.app, ["agent", "init", "--pass-vault", "agents"], env={"STRANDBOX_AGENT_KEY": ""})
    assert r.exit_code == 0, r.output
    got = json.loads(seen.read_text())
    assert got["argv"] == ["item", "create", "note", "--vault-name", "agents", "--from-template", "-"]
    tpl = json.loads(got["stdin"])
    assert tpl["title"] == "Strandbox agent key"
    decode_agent_secret(tpl["note"])
    assert tpl["note"] not in r.output and PREFIX not in r.output
    assert "pass://agents/Strandbox agent key/note" in r.output


def test_login_checks_the_pasted_token_and_never_prints_it(world, monkeypatch):
    opened = []
    monkeypatch.setattr(agent_cli.webbrowser, "open", opened.append)
    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: REFRESH)
    monkeypatch.setattr(
        agent_cli,
        "WorkerTokenProvider",
        lambda tok, api: WorkerTokenProvider(tok, api, transport=world.worker),
    )
    monkeypatch.setattr(
        agent_cli, "GDriveAdapter", lambda tokens: GDriveAdapter(tokens, transport=world.drive.transport)
    )
    r = runner.invoke(agent_cli.app, ["login"])
    assert r.exit_code == 0, r.output
    assert opened == ["https://strandbox.app/agent-login.html"]
    assert "agent@example.com" in r.output and REFRESH not in r.output
    assert "STRANDBOX_GOOGLE_REFRESH = " in r.output
    monkeypatch.setattr(agent_cli.getpass, "getpass", lambda _p: "1//wrong")
    r2 = runner.invoke(agent_cli.app, ["login", "--no-browser"])
    assert r2.exit_code != 0 and "1//wrong" not in r2.output


def test_agent_join_whoami_and_lists(world):
    r = runner.invoke(
        agent_cli.app,
        ["agent", "join", f"https://drive.google.com/drive/folders/{world.owner.folder.id}", "--alias", "home"],
    )
    assert r.exit_code == 0, r.output
    assert "pending admission" in r.output and words(world.secret) in r.output
    who = json.loads(runner.invoke(agent_cli.app, ["agent", "whoami"]).output)
    assert who["member_id"] == world.secret.identity.member_id and who["google_account"] == "agent@example.com"
    lists = json.loads(runner.invoke(agent_cli.app, ["agent", "lists"]).output)
    assert [(x["folder_id"], x["alias"]) for x in lists] == [(world.owner.folder.id, "home")]
    world.owner.sync()
    world.owner.admit_pending()
    r = runner.invoke(agent_cli.app, ["agent", "join", "home"])
    assert "active member of 'Home'" in r.output


def run_main(monkeypatch, capsys, *args):
    monkeypatch.setattr(sys, "argv", ["strandbox-tasks", *args])
    try:
        cli.main()
        code = 0
    except SystemExit as e:
        code = e.code or 0
    out = capsys.readouterr()
    return code, out.out, out.err


def test_strandbox_tasks_on_a_drive_list(world, monkeypatch, capsys):
    folder = world.owner.folder.id
    run_main(monkeypatch, capsys, "--drive", folder, "join")
    world.owner.sync()
    world.owner.admit_pending()
    code, out, err = run_main(monkeypatch, capsys, "--drive", folder, "add", "Bread", "--notes", "rye")
    assert code == 0, err
    bread = out.strip()
    assert run_main(monkeypatch, capsys, "--drive", folder, "done", world.milk)[0] == 0
    code, _, err = run_main(
        monkeypatch, capsys, f"--drive={folder}", "edit", bread, "--title", "Rye bread", "--priority", "2"
    )
    assert code == 0, err
    tasks = json.loads(run_main(monkeypatch, capsys, "--drive", folder, "list", "--json")[1])
    assert tasks[bread]["title"] == "Rye bread" and tasks[bread]["priority"] == 2 and tasks[world.milk]["done"]
    assert run_main(monkeypatch, capsys, "--drive", folder, "delete", bread)[0] == 0
    world.owner.sync()
    assert [t["title"] for t in TaskList(world.owner).tasks().values()] == ["Milk"]
    code, _, err = run_main(monkeypatch, capsys, "--drive", folder, "whoami")
    assert code == 2 and "does not work on a Drive list" in err
    code, _, err = run_main(monkeypatch, capsys, "--drive", folder, "edit", bread)
    assert code != 0


def test_strandbox_tasks_drive_without_secrets_fails_with_one_line(world, monkeypatch, capsys):
    monkeypatch.delenv("STRANDBOX_AGENT_KEY")
    code, _, err = run_main(monkeypatch, capsys, "--drive", world.owner.folder.id, "list")
    assert code == 1 and err.startswith("error: STRANDBOX_AGENT_KEY is not set")


def test_the_agent_admits_attested_invitees_when_it_runs(world):
    a = agent_mod.Agent.from_env()
    with a.lock():
        a.open(world.owner.folder.id)
    world.owner.sync()
    world.owner.admit_pending()
    bob = world.drive.add_account("bob@example.com")
    world.owner.invite("bob@example.com")
    meB = Me(generate_identity(), generate_device())
    ListEngine.open(
        GDriveAdapter(lambda _r: bob.token, transport=world.drive.transport), world.owner.folder, meB, TASKS_APP
    )
    with a.lock():
        e = a.open(world.owner.folder.id)
    assert a.admitted == [meB.identity.member_id]
    assert meB.identity.member_id in e.report().active
