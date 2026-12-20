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
        "--storage",
        "simulated",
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


def test_cli_owner_commands(tmp_path, monkeypatch):
    """remove, remove --rotate, rotate, transfer, leave — with two agents sharing a local directory."""
    monkeypatch.chdir(tmp_path)
    lst = tmp_path / "team"
    agents = {}
    for name in ("owner", "bob", "carol"):
        home, rec = tmp_path / f"home-{name}", tmp_path / f"rec-{name}.txt"
        run(
            "init",
            "--storage",
            "simulated",
            "--storage",
            "simulated",
            "--home",
            home,
            "--account-id",
            f"acct-{name}",
            "--email",
            f"{name}@example.com",
            "--recovery-out",
            rec,
        )
        common = ["--home", home, "--recovery-file", rec]
        agents[name] = (common, json.loads(run("whoami", *common))["member_id"])
    owner, bob, carol = (agents[n][0] for n in ("owner", "bob", "carol"))
    run("create", *owner, lst, "--name", "Team")
    (lst / ".meta" / "accounts.json").write_text(json.dumps({f"{n}@example.com": f"acct-{n}" for n in agents}))
    for name in ("bob", "carol"):
        run("invite", *owner, lst, f"{name}@example.com")
        assert run("join", *agents[name][0], lst).strip() == "pending admission"
        assert run("admit", *owner, lst).strip() == agents[name][1]
    genesis = json.loads(run("sync", *owner, lst))["epoch"]

    # only the owner removes or rotates
    for cmd in (["remove", *bob, lst, agents["carol"][1]], ["rotate", *bob, lst]):
        r = runner.invoke(app, [str(a) for a in cmd])
        assert r.exit_code != 0 and isinstance(r.exception, PermissionError)
    # rotate alone, then remove without rotation (no output, same epoch), then remove --rotate
    e1 = run("rotate", *owner, lst).strip()
    assert e1.startswith("e_") and e1 != genesis
    run("add", *carol, lst, "from carol")
    assert run("remove", *owner, lst, agents["carol"][1]).strip() == ""
    report = json.loads(run("sync", *owner, lst))
    assert report["epoch"] == e1 and report["active"] == sorted(agents[n][1] for n in ("owner", "bob"))
    r = runner.invoke(app, ["list", *[str(a) for a in carol], str(lst)])
    assert r.exit_code != 0  # unshared: Carol's client is refused by the storage
    # transfer to Bob; the former owner leaves; Bob is now the owner and can rotate
    r = runner.invoke(app, ["leave", *[str(a) for a in owner], str(lst)])
    assert r.exit_code != 0 and "owner cannot leave" in str(r.exception)
    run("transfer", *owner, lst, agents["bob"][1])
    run("leave", *owner, lst)
    e2 = run("rotate", *bob, lst).strip()
    report = json.loads(run("sync", *bob, lst))
    assert (report["owner"], report["active"], report["epoch"]) == (agents["bob"][1], [agents["bob"][1]], e2)
    assert report["issues"] == []
    assert "from carol" in run("list", *bob, lst)


def test_cli_refuses_a_home_inside_the_list_directory(tmp_path):
    lst = tmp_path / "shared"
    lst.mkdir()
    home = lst / "home"
    rec = tmp_path / "recovery.txt"
    run("init", "--home", home, "--email", "a@example.org", "--recovery-out", rec)
    r = runner.invoke(app, ["create", "--home", str(home), "--recovery-file", str(rec), str(lst), "--name", "x"])
    assert r.exit_code != 0
    assert "must not be inside the list directory" in r.output
    assert not (lst / "list.json").exists()


def test_cli_default_account_label_is_not_the_email_and_lists_hold_no_address(tmp_path):
    home, rec, lst = tmp_path / "home", tmp_path / "recovery.txt", tmp_path / "shared"
    run("init", "--home", home, "--email", "a@example.org", "--recovery-out", rec)
    assert "@" not in json.loads((home / "config.json").read_text())["account_id"]
    lst.mkdir()
    r = runner.invoke(app, ["create", "--home", str(home), "--recovery-file", str(rec), str(lst), "--name", "x"])
    assert r.exit_code == 0, r.output
    r = runner.invoke(app, ["invite", "--home", str(home), "--recovery-file", str(rec), str(lst), "b@example.org"])
    assert r.exit_code == 0, r.output
    files = [p for p in lst.rglob("*") if p.is_file()]
    assert files and not [p for p in files if b"@example.org" in p.read_bytes()]
