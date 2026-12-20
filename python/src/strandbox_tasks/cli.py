"""strandbox-tasks: minimal agent CLI operating on a list stored in a local directory.

The agent "home" directory contains:
- config.json   : {"provider", "account_id", "email"} (simulated storage account)
- identity.enc  : encrypted identity bundle (unlocked with the recovery key, no passkey on the CLI)
- device.key    : Ed25519 seed of the dedicated device key (base64, mode 0600)
The recovery phrase is read from $STRANDBOX_RECOVERY_PHRASE or from the --recovery-file file.
"""

import json
import os
from pathlib import Path
from typing import Annotated, Any

import typer

from strandbox.encoding import b64, from_b64
from strandbox.engine import ListEngine, Me
from strandbox.keys import (
    bundle_of,
    device_from_seed,
    fingerprint,
    generate_device,
    generate_identity,
    generate_recovery_key,
    identity_from_bundle,
    open_identity_with_recovery,
    recovery_key_from_phrase,
    recovery_key_to_phrase,
    seal_identity,
)
from strandbox.storage import FileStore, LocalDirAdapter
from strandbox.ydoc import set_settings

from .api import TaskList
from .doc import TASKS_APP

app = typer.Typer(help="Strandbox — task lists (format v2), offline POC", no_args_is_help=True)

HomeOpt = Annotated[Path, typer.Option("--home", envvar="STRANDBOX_HOME", help="Agent home directory")]
RecOpt = Annotated[
    Path | None,
    typer.Option("--recovery-file", envvar="STRANDBOX_RECOVERY_FILE", help="Recovery phrase file"),
]
ListArg = Annotated[Path, typer.Argument(help="List directory")]


def _write_secret(p: Path, data: str) -> None:
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(data)


def _load(home: Path, recovery_file: Path | None) -> tuple[LocalDirAdapter, Me]:
    cfg = json.loads((home / "config.json").read_text())
    phrase = os.environ.get("STRANDBOX_RECOVERY_PHRASE")
    if phrase is None and recovery_file is not None:
        phrase = recovery_file.read_text()
    if phrase is None:
        raise typer.BadParameter("recovery phrase missing (STRANDBOX_RECOVERY_PHRASE or --recovery-file)")
    bundle = open_identity_with_recovery(
        json.loads((home / "identity.enc").read_text()), recovery_key_from_phrase(phrase)
    )
    device = device_from_seed(from_b64((home / "device.key").read_text().strip()))
    adapter = LocalDirAdapter(cfg["provider"], cfg["account_id"], cfg["email"], base=Path.cwd())
    return adapter, Me(identity_from_bundle(bundle), device)


def _store(home: Path, lst: Path) -> FileStore:
    """Local copy of the raw signed lines, kept in the agent home (FORMAT.md § 10.2)."""
    list_id = json.loads((lst / "list.json").read_text())["list_id"]
    return FileStore(home / "store" / list_id)


def _open(home: Path, recovery_file: Path | None, lst: Path) -> ListEngine:
    adapter, me = _load(home, recovery_file)
    return ListEngine.open(adapter, adapter.folder(lst), me, TASKS_APP, store=_store(home, lst))


def _print(obj: Any) -> None:
    typer.echo(json.dumps(obj, ensure_ascii=False, indent=1, sort_keys=True))


@app.command()
def init(
    home: HomeOpt,
    account_id: Annotated[str, typer.Option()],
    email: Annotated[str, typer.Option()],
    provider: Annotated[str, typer.Option()] = "local",
    recovery_out: Annotated[Path | None, typer.Option(help="Write the phrase here (0600)")] = None,
) -> None:
    """Generates the identity, the dedicated device key and the recovery key."""
    home.mkdir(parents=True, exist_ok=True)
    if (home / "identity.enc").exists():
        raise typer.BadParameter("identity already exists")
    ident = generate_identity()
    rk = generate_recovery_key()
    (home / "identity.enc").write_text(json.dumps(seal_identity(bundle_of(ident), [], rk)))
    _write_secret(home / "device.key", b64(generate_device().seed))
    (home / "config.json").write_text(json.dumps({"provider": provider, "account_id": account_id, "email": email}))
    phrase = recovery_key_to_phrase(rk)
    if recovery_out:
        _write_secret(recovery_out, phrase)
        typer.echo(f"member_id={ident.member_id} ; recovery phrase written to {recovery_out}")
    else:
        typer.echo("Recovery phrase (shown only once, write it down on paper):")
        typer.echo(phrase)
    typer.echo("fingerprint: " + " ".join(fingerprint(ident.ed_pub, ident.age_recipient)))


@app.command()
def whoami(home: HomeOpt, recovery_file: RecOpt = None) -> None:
    """Shows member-id, device-id and fingerprint (no secret)."""
    _, me = _load(home, recovery_file)
    fp = fingerprint(me.identity.ed_pub, me.identity.age_recipient)
    _print({"member_id": me.identity.member_id, "device_id": me.device.device_id, "fingerprint": fp})


@app.command()
def create(home: HomeOpt, lst: ListArg, name: Annotated[str, typer.Option()], recovery_file: RecOpt = None) -> None:
    """Creates a new list in the given directory (which must not exist)."""
    adapter, me = _load(home, recovery_file)
    adapter._base = lst.resolve().parent
    list_store = FileStore(home / "store" / "pending")
    e = ListEngine.create(adapter, me, TASKS_APP, lst.name, store=list_store)
    list_store.move(home / "store" / e.list_id)
    if name != lst.name:
        e.transact(lambda d: set_settings(d, {"name": name}))
    typer.echo(e.list_id)


@app.command()
def join(home: HomeOpt, lst: ListArg, recovery_file: RecOpt = None) -> None:
    """Opens a shared list: writes members/<me>.json (pending admission)."""
    e = _open(home, recovery_file, lst)
    typer.echo("active member" if e.has_key() else "pending admission")


@app.command()
def sync(
    home: HomeOpt,
    lst: ListArg,
    maintain: Annotated[bool, typer.Option("--maintain", help="Also merge sibling epochs and top up keys")] = False,
    recovery_file: RecOpt = None,
) -> None:
    """Syncs and prints the report (epoch, owner, issues, repaired files, pending invitees, access without a key)."""
    e = _open(home, recovery_file, lst)
    r = e.report()
    repaired = r.repaired
    if maintain:
        e.maintain()
        e.sync()
    e.check_access()
    r = e.report()
    _print(
        {
            "epoch": r.epoch,
            "heads": r.heads,
            "owner": r.owner,
            "active": r.active,
            "issues": [i.as_dict() for i in r.issues],
            "repaired": repaired,
            "pending": [p.__dict__ for p in r.pending],
            "access_without_key": r.access_without_key,
        }
    )


@app.command()
def checkpoint(home: HomeOpt, lst: ListArg, recovery_file: RecOpt = None) -> None:
    """Writes a checkpoint: the heads this device has seen for every file (makes truncation provable)."""
    _open(home, recovery_file, lst).checkpoint()


@app.command()
def restore(home: HomeOpt, lst: ListArg, path: str, recovery_file: RecOpt = None) -> None:
    """Restores another device's truncated or missing file from the local copy (explicit, prefix-extending only)."""
    _open(home, recovery_file, lst).restore_file(path)


@app.command("list")
def list_cmd(
    home: HomeOpt,
    lst: ListArg,
    all_: Annotated[bool, typer.Option("--all")] = False,
    as_json: Annotated[bool, typer.Option("--json")] = False,
    recovery_file: RecOpt = None,
) -> None:
    """Lists tasks."""
    tasks = TaskList(_open(home, recovery_file, lst)).tasks(include_deleted=all_)
    if as_json:
        _print(tasks)
        return
    for tid, t in sorted(tasks.items(), key=lambda kv: kv[1].get("order", kv[0])):
        mark = "x" if t.get("done") else " "
        typer.echo(f"[{mark}] {tid}  {t.get('title', '')}" + ("  (deleted)" if t.get("deleted") else ""))


@app.command()
def state(home: HomeOpt, lst: ListArg, recovery_file: RecOpt = None) -> None:
    """Prints the canonical state (JCS), used for interoperability."""
    typer.echo(_open(home, recovery_file, lst).state_json())


@app.command()
def add(
    home: HomeOpt,
    lst: ListArg,
    title: str,
    priority: Annotated[int, typer.Option()] = 0,
    due: Annotated[str | None, typer.Option()] = None,
    label: Annotated[list[str] | None, typer.Option()] = None,
    notes: Annotated[str, typer.Option()] = "",
    recovery_file: RecOpt = None,
) -> None:
    """Creates a task (create operation)."""
    tl = TaskList(_open(home, recovery_file, lst))
    typer.echo(tl.create(title, priority=priority, due=due, labels=label or [], notes=notes))


@app.command("set")
def set_cmd(home: HomeOpt, lst: ListArg, task_id: str, field: str, value: str, recovery_file: RecOpt = None) -> None:
    """Changes a field (set operation). VALUE is parsed as JSON when possible (e.g. 2, true, null, ["a"])."""
    try:
        v: Any = json.loads(value)
    except json.JSONDecodeError:
        v = value
    if field in ("title", "notes", "order") and not isinstance(v, str):
        v = value
    TaskList(_open(home, recovery_file, lst)).set(task_id, field, v)


@app.command()
def done(
    home: HomeOpt,
    lst: ListArg,
    task_id: str,
    undo: Annotated[bool, typer.Option("--undo")] = False,
    recovery_file: RecOpt = None,
) -> None:
    """Marks a task done (done operation)."""
    TaskList(_open(home, recovery_file, lst)).done(task_id, not undo)


@app.command()
def delete(home: HomeOpt, lst: ListArg, task_id: str, recovery_file: RecOpt = None) -> None:
    """Soft delete (delete operation)."""
    TaskList(_open(home, recovery_file, lst)).delete(task_id)


@app.command()
def invite(home: HomeOpt, lst: ListArg, email: str, recovery_file: RecOpt = None) -> None:
    """Shares the folder and writes a signed invite entry."""
    _open(home, recovery_file, lst).invite(email)


@app.command()
def admit(home: HomeOpt, lst: ListArg, recovery_file: RecOpt = None) -> None:
    """Admits consistent invitees (modifiedBy, invitation, signature)."""
    for m in _open(home, recovery_file, lst).admit_pending():
        typer.echo(m)


@app.command()
def remove(
    home: HomeOpt,
    lst: ListArg,
    member_id: str,
    rotate: Annotated[bool, typer.Option("--rotate", help="Also rotate the key (new epoch)")] = False,
    recovery_file: RecOpt = None,
) -> None:
    """Owner only. Removes a member: unshare + signed entry. Without --rotate the key does not change."""
    epoch = _open(home, recovery_file, lst).remove(member_id, rotate=rotate)
    if epoch:
        typer.echo(epoch)


@app.command()
def rotate(home: HomeOpt, lst: ListArg, recovery_file: RecOpt = None) -> None:
    """Owner only. Starts a new epoch with a fresh key for the current members (prints the epoch id)."""
    typer.echo(_open(home, recovery_file, lst).rotate())


@app.command()
def transfer(home: HomeOpt, lst: ListArg, member_id: str, recovery_file: RecOpt = None) -> None:
    """Owner only. Hands ownership of the list to another current member."""
    _open(home, recovery_file, lst).transfer(member_id)


@app.command()
def leave(home: HomeOpt, lst: ListArg, recovery_file: RecOpt = None) -> None:
    """Leaves the list (any member except the owner, who must transfer ownership first)."""
    _open(home, recovery_file, lst).leave()


if __name__ == "__main__":
    app()
