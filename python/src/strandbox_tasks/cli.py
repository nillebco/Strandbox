"""strandbox-tasks: minimal agent CLI operating on a list stored in a local directory, or on Google Drive.

`strandbox-tasks --drive <folder link or id> <command> …` works on a Drive list as the agent member set up with
`strandbox agent init` / `strandbox login` (secrets from STRANDBOX_AGENT_KEY and STRANDBOX_GOOGLE_REFRESH, see
strandbox_tasks.agent and docs/proposals/0007-python-agent.md). Otherwise:

The agent "home" directory contains:
- config.json   : {"storage", "provider", "account_id", "email"}
- identity.enc  : encrypted identity bundle (unlocked with the recovery key, no passkey on the CLI)
- device.key    : Ed25519 seed of the dedicated device key (base64, mode 0600)
The recovery phrase is read from $STRANDBOX_RECOVERY_PHRASE or from the --recovery-file file.
"""

import contextlib
import json
import os
import sys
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
from strandbox.storage import (
    FileStore,
    LocalDirAdapter,
    StorageAccessError,
    StorageConflictError,
    StorageNotFoundError,
    SyncedDirAdapter,
)
from strandbox.ydoc import set_settings

from . import agent as agent_mod
from .api import TaskList
from .doc import TASKS_APP

StorageError = (StorageAccessError, StorageConflictError, StorageNotFoundError)

app = typer.Typer(
    pretty_exceptions_enable=False,
    help="Strandbox — task lists on a local or synced directory, or on Google Drive (--drive)",
    no_args_is_help=True,
)

DRIVE_PREFIX = "gdrive:"


@app.callback()
def _root(
    drive: Annotated[
        str | None,
        typer.Option(
            "--drive",
            help="Work on a Google Drive list (folder link or id) as the agent member; put it before the command",
        ),
    ] = None,
) -> None:
    if drive is not None:  # main() turns `--drive X cmd` into `cmd gdrive:X`; anything else is a misuse
        raise typer.BadParameter("put --drive before the command: strandbox-tasks --drive <folder> <command> …")


HomeOpt = Annotated[
    Path | None, typer.Option("--home", envvar="STRANDBOX_HOME", help="Agent home directory (local storage)")
]
RecOpt = Annotated[
    Path | None,
    typer.Option("--recovery-file", envvar="STRANDBOX_RECOVERY_FILE", help="Recovery phrase file"),
]
ListArg = Annotated[Path, typer.Argument(help="List directory")]


def _write_secret(p: Path, data: str) -> None:
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(data)


def _need_home(home: Path | None) -> Path:
    if home is None:
        raise typer.BadParameter("--home (or STRANDBOX_HOME) is required for a local list")
    return home


def _is_drive(lst: Path | str) -> bool:
    return str(lst).startswith(DRIVE_PREFIX)


def _load(home: Path | None, recovery_file: Path | None) -> tuple[LocalDirAdapter, Me]:
    home = _need_home(home)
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
    adapter: LocalDirAdapter | SyncedDirAdapter
    if cfg.get("storage", "simulated") == "synced":
        adapter = SyncedDirAdapter(cfg["account_id"], cfg["email"], base=Path.cwd())
    else:
        adapter = LocalDirAdapter(cfg["provider"], cfg["account_id"], cfg["email"], base=Path.cwd())
    return adapter, Me(identity_from_bundle(bundle), device)


def _manual(adapter: LocalDirAdapter | SyncedDirAdapter) -> bool:
    """Is sharing done by hand in the provider's app (no access list on this storage)?"""
    return not adapter.capabilities.access_list


def _check_home(home: Path, lst: Path) -> None:
    """The home holds secrets; a list directory is shared with others."""
    if home.resolve().is_relative_to(lst.resolve()):
        raise typer.BadParameter("the home directory must not be inside the list directory: it holds your keys")


def _store(home: Path, lst: Path) -> FileStore:
    """Local copy of the raw signed lines, kept in the agent home (FORMAT.md § 10.2)."""
    list_id = json.loads((lst / "list.json").read_text())["list_id"]
    return FileStore(home / "store" / list_id)


# the agent's lock, held from the open of a Drive list until the command ends (released by main(), or by the next
# open in the same process)
_drive_lock = contextlib.ExitStack()


def _open_drive(lst: Path | str) -> ListEngine:
    """Drive list as the agent member, under the agent's lock (proposal 0007 § 1)."""
    _drive_lock.close()
    a = agent_mod.Agent.from_env()
    _drive_lock.enter_context(a.lock())
    return a.open(str(lst)[len(DRIVE_PREFIX) :])


def _open(home: Path | None, recovery_file: Path | None, lst: Path) -> ListEngine:
    if _is_drive(lst):
        return _open_drive(lst)
    home = _need_home(home)
    _check_home(home, lst)
    adapter, me = _load(home, recovery_file)
    # auto_upgrade: the owner's sync removes the email addresses of a v2 list from the folder (docs/proposals/0006)
    return ListEngine.open(adapter, adapter.folder(lst), me, TASKS_APP, store=_store(home, lst), auto_upgrade=True)


def _print(obj: Any) -> None:
    typer.echo(json.dumps(obj, ensure_ascii=False, indent=1, sort_keys=True))


@app.command()
def init(
    home: HomeOpt,
    email: Annotated[
        str,
        typer.Option(
            help="Your email, as the inviter types it. Only its per-list digest is stored. Nothing verifies it."
        ),
    ],
    account_id: Annotated[
        str | None,
        typer.Option(help="Account label, stored in clear: never an email (default: derived from your member id)"),
    ] = None,
    storage: Annotated[
        str,
        typer.Option(
            help="synced: a folder kept in sync by a desktop client (Proton Drive, Dropbox, Google Drive). "
            "simulated: the provider simulation used by the tests."
        ),
    ] = "synced",
    provider: Annotated[str, typer.Option(help="Provider name, simulated storage only")] = "local",
    recovery_out: Annotated[Path | None, typer.Option(help="Write the phrase here (0600)")] = None,
) -> None:
    """Generates the identity, the dedicated device key and the recovery key."""
    if storage not in ("synced", "simulated"):
        raise typer.BadParameter("storage must be 'synced' or 'simulated'")
    home = _need_home(home)
    home.mkdir(parents=True, exist_ok=True)
    if (home / "identity.enc").exists():
        raise typer.BadParameter("identity already exists")
    ident = generate_identity()
    rk = generate_recovery_key()
    (home / "identity.enc").write_text(json.dumps(seal_identity(bundle_of(ident), [], rk)))
    _write_secret(home / "device.key", b64(generate_device().seed))
    cfg = {
        "storage": storage,
        "provider": SyncedDirAdapter.provider if storage == "synced" else provider,
        "account_id": account_id or f"member-{ident.member_id[:12]}",
        "email": email,
    }
    (home / "config.json").write_text(json.dumps(cfg))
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
    """Creates a new list in the given directory.

    Synced storage: the directory may already exist (the folder you shared), but must not hold a list.
    """
    if _is_drive(lst):
        raise typer.BadParameter(
            "create a Drive list in the web app, share it with the agent, then `strandbox agent join`"
        )
    home = _need_home(home)
    _check_home(home, lst)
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
    if not e.has_key() and not e.adapter.capabilities.attestation:
        me = e.me.identity
        typer.echo(f"member id: {me.member_id}")
        typer.echo("fingerprint: " + " ".join(fingerprint(me.ed_pub, me.age_recipient)))
        typer.echo("Give your member id and these six words to a member over another channel (call, in person).")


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
            "access_without_key": r.access_without_key
            if r.access_without_key is not None
            else "access list unavailable for this storage",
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
def edit(
    home: HomeOpt,
    lst: ListArg,
    task_id: str,
    title: Annotated[str | None, typer.Option()] = None,
    notes: Annotated[str | None, typer.Option()] = None,
    due: Annotated[str | None, typer.Option(help="ISO date, or 'none' to clear")] = None,
    priority: Annotated[int | None, typer.Option(min=0, max=3)] = None,
    label: Annotated[list[str] | None, typer.Option(help="Replaces the labels (repeat the option)")] = None,
    recovery_file: RecOpt = None,
) -> None:
    """Changes several fields of a task at once (one set operation per field)."""
    fields: dict[str, Any] = {
        k: v
        for k, v in {"title": title, "notes": notes, "priority": priority, "labels": label}.items()
        if v is not None
    }
    if due is not None:
        fields["due"] = None if due.lower() == "none" else due
    if not fields:
        raise typer.BadParameter("nothing to change: give --title, --notes, --due, --priority or --label")
    tl = TaskList(_open(home, recovery_file, lst))
    if task_id not in tl.tasks(include_deleted=True):
        raise ValueError(f"unknown task: {task_id}")
    for k, v in fields.items():
        tl.set(task_id, k, v)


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
    """Writes a signed invite entry (and shares the folder when the storage can)."""
    e = _open(home, recovery_file, lst)
    e.invite(email)
    if _manual(e.adapter):
        typer.echo(f"Invitation recorded. Now share this folder with {email} in your storage provider's app.")


@app.command()
def admit(
    home: HomeOpt,
    lst: ListArg,
    member: Annotated[str | None, typer.Option(help="Member id to admit (required on synced storage)")] = None,
    fingerprint_words: Annotated[
        str | None,
        typer.Option("--fingerprint", help="The six words the invitee read to you over another channel"),
    ] = None,
    recovery_file: RecOpt = None,
) -> None:
    """Admits invitees. Synced storage: one member at a time, with the fingerprint they gave you out of band."""
    e = _open(home, recovery_file, lst)
    if member is not None:
        e.admit(member, fingerprint_words)
        typer.echo(member)
        return
    if not e.adapter.capabilities.attestation:
        raise typer.BadParameter('this storage has no attestation: use --member ID --fingerprint "six words"')
    for m in e.admit_pending():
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
    e = _open(home, recovery_file, lst)
    who = e.email_of(member_id) or f"member {member_id}"
    epoch = e.remove(member_id, rotate=rotate)
    if epoch:
        typer.echo(epoch)
    if _manual(e.adapter):
        typer.echo(
            f"Removal recorded. Now stop sharing this folder with {who} in your storage provider's app.", err=True
        )
        if not epoch:
            typer.echo("Until you do (or rotate), they can still read and write the list.", err=True)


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
    e = _open(home, recovery_file, lst)
    e.leave()
    if _manual(e.adapter):
        typer.echo("You left the list. You can now remove the folder from your storage provider's app.")


_NO_LIST = {"init", "whoami", "create"}


def rewrite_drive_args(argv: list[str]) -> list[str]:
    """`--drive X cmd args…` → `cmd gdrive:X args…` (the list argument of every list command)."""
    out = list(argv)
    for i, a in enumerate(out):
        if a == "--drive" or a.startswith("--drive="):
            value = a.split("=", 1)[1] if "=" in a else (out[i + 1] if i + 1 < len(out) else "")
            del out[i : i + (1 if "=" in a else 2)]
            if not value or i >= len(out) or out[i].startswith("-"):
                raise typer.BadParameter("usage: strandbox-tasks --drive <folder link or id> <command> …")
            if out[i] in _NO_LIST:
                raise typer.BadParameter(f"{out[i]} does not work on a Drive list")
            out.insert(i + 1, DRIVE_PREFIX + value)
            return out
        if not a.startswith("-"):
            return out  # the command: a later --drive belongs to it (and is refused by the callback)
    return out


def main() -> None:
    """Console entry point: expected failures are printed as one line instead of a traceback."""
    try:
        args = rewrite_drive_args(sys.argv[1:])
    except typer.BadParameter as e:
        typer.echo(f"error: {e.message}", err=True)
        raise SystemExit(2) from None
    try:
        app(args=args, prog_name="strandbox-tasks")
    except (
        ValueError,
        PermissionError,
        FileNotFoundError,
        agent_mod.GoogleAuthError,
        agent_mod.DriveApiError,
        *StorageError,
    ) as e:
        typer.echo(f"error: {e}", err=True)
        raise SystemExit(1) from None
    finally:
        _drive_lock.close()


if __name__ == "__main__":
    main()
