import json

from typer.testing import CliRunner

from strandbox_tasks.cli import app

runner = CliRunner()


def run(*args, env=None):
    r = runner.invoke(app, [str(a) for a in args], env=env)
    assert r.exit_code == 0, r.output
    return r.output


def test_cli_end_to_end(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    home = tmp_path / "agent-home"
    rec = tmp_path / "recovery.txt"
    out = run(
        "init",
        "--home",
        home,
        "--account-id",
        "acct-agent",
        "--email",
        "agent@example.com",
        "--recovery-out",
        rec,
    )
    assert "recovery phrase written" in out
    assert (home / "device.key").stat().st_mode & 0o777 == 0o600
    assert rec.read_text() not in out
    lst = tmp_path / "home"
    common = ["--home", home, "--recovery-file", rec]
    run("create", *common, lst, "--name", "Home")
    tid = run("add", *common, lst, "Change the light bulb", "--priority", "2", "--label", "diy").strip()
    run("done", *common, lst, tid)
    run("set", *common, lst, tid, "notes", "E27")
    tid2 = run("add", *common, lst, "Take out the bins").strip()
    run("delete", *common, lst, tid2)
    tasks = json.loads(run("list", *common, lst, "--json"))
    assert list(tasks) == [tid]
    assert tasks[tid]["done"] is True and tasks[tid]["notes"] == "E27" and tasks[tid]["labels"] == ["diy"]
    assert "[x]" in run("list", *common, lst)
    state = json.loads(run("state", *common, lst))
    assert state["settings"]["name"] == "Home"
    report = json.loads(run("sync", *common, lst))
    assert report["issues"] == [] and report["epoch"].startswith("e_") and report["heads"] == [report["epoch"]]
    assert sorted(p.name for p in (home / "store").iterdir()) == [
        json.loads((lst / "list.json").read_text())["list_id"]
    ]
    who = json.loads(run("whoami", *common))
    assert len(who["fingerprint"]) == 6
