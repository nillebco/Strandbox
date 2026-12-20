"""strandbox: set up a headless agent member for task lists on Google Drive (docs/proposals/0007-python-agent.md).

    strandbox agent init        create the agent identity; prints the secret once (or stores it with pass-cli)
    strandbox login             one-time Google sign-in of the agent's Google account, in a browser
    strandbox agent join LINK   open a list shared with the agent's Google account (writes its member document)
    strandbox agent whoami      member id, device id, fingerprint, Google account
    strandbox agent lists       the lists this agent has joined (local index)

Secrets never touch the disk: they are printed once, or handed to `pass-cli` on stdin, and read back from the
environment (STRANDBOX_AGENT_KEY, STRANDBOX_GOOGLE_REFRESH) that fnox fills at run time.
"""

from __future__ import annotations

import getpass
import json
import os
import shutil
import subprocess
import sys
import webbrowser
from typing import Annotated, Any

import typer

from strandbox.agent_secret import AgentSecretError, encode_agent_secret, generate_agent_secret
from strandbox.google_auth import DEFAULT_API, GoogleAuthError, WorkerTokenProvider, check_api
from strandbox.keys import fingerprint
from strandbox.storage import StorageAccessError, StorageConflictError, StorageNotFoundError
from strandbox.storage_gdrive import DriveApiError, GDriveAdapter

from . import agent as agent_mod
from .agent import AgentConfigError

KEY_TITLE = "Strandbox agent key"
REFRESH_TITLE = "Strandbox agent Google refresh token"

app = typer.Typer(pretty_exceptions_enable=False, no_args_is_help=True, help="Strandbox agent setup (Google Drive)")
agent_app = typer.Typer(no_args_is_help=True, help="The agent member: identity, lists")
app.add_typer(agent_app, name="agent")

VaultOpt = Annotated[
    str | None,
    typer.Option("--pass-vault", help="Store the secret in this Proton Pass vault with pass-cli (stdin, never argv)"),
]


def _print(obj: Any) -> None:
    typer.echo(json.dumps(obj, ensure_ascii=False, indent=1, sort_keys=True))


def store_in_pass(vault: str, title: str, secret: str) -> None:
    """Creates a Proton Pass note holding `secret`, passed on stdin (`--from-template -`), never in argv."""
    exe = shutil.which("pass-cli")
    if exe is None:
        raise typer.BadParameter("pass-cli is not installed (https://proton.me/download/pass-cli)")
    tpl = json.dumps({"title": title, "note": secret, "extra_fields": []})
    r = subprocess.run(  # noqa: S603 (fixed argv, the secret goes through stdin)
        [exe, "item", "create", "note", "--vault-name", vault, "--from-template", "-"],
        input=tpl,
        capture_output=True,
        text=True,
        check=False,
    )
    if r.returncode != 0:
        detail = (r.stderr or "").replace(secret, "[secret]").strip().splitlines()[-1:] or [""]
        raise typer.BadParameter(f"pass-cli could not store the item ({detail[0]})")


def fnox_snippet(vault: str, name: str, title: str) -> str:
    return f'{name} = {{ value = "pass://{vault}/{title}/note" }}'


def _hint_storage(vault_hint: str, name: str, title: str) -> None:
    typer.echo("")
    typer.echo(f'Store it in Proton Pass as a note titled "{title}" (in the app, or rerun with --pass-vault VAULT),')
    typer.echo("then declare it in your fnox.toml:")
    typer.echo("")
    typer.echo(f"  {fnox_snippet(vault_hint, name, title)}")


@agent_app.command("init")
def agent_init(
    pass_vault: VaultOpt = None,
    title: Annotated[str, typer.Option(help="Title of the Proton Pass item")] = KEY_TITLE,
) -> None:
    """Creates a new agent member (identity + device key). The secret is shown ONCE, or stored with pass-cli."""
    if os.environ.get("STRANDBOX_AGENT_KEY"):
        typer.echo("note: STRANDBOX_AGENT_KEY is already set; this creates a different, new agent.", err=True)
    s = generate_agent_secret()
    secret = encode_agent_secret(s)
    words = " ".join(fingerprint(s.identity.ed_pub, s.identity.age_recipient))
    if pass_vault:
        store_in_pass(pass_vault, title, secret)
        typer.echo(f'Agent key stored in Proton Pass: vault "{pass_vault}", item "{title}". Declare it in fnox.toml:')
        typer.echo("")
        typer.echo(f"  {fnox_snippet(pass_vault, 'STRANDBOX_AGENT_KEY', title)}")
    else:
        typer.echo("Agent key (STRANDBOX_AGENT_KEY), shown only once. Anyone holding it can act as this agent:")
        typer.echo("")
        typer.echo(secret)
        _hint_storage("<vault>", "STRANDBOX_AGENT_KEY", title)
    typer.echo("")
    typer.echo(f"member id:   {s.identity.member_id}")
    typer.echo(f"device id:   {s.device.device_id}")
    typer.echo(f"fingerprint: {words}")
    typer.echo("Use this key on one machine at a time (one key = one device). Next: `strandbox login`.")


@app.command()
def login(
    pass_vault: VaultOpt = None,
    title: Annotated[str, typer.Option(help="Title of the Proton Pass item")] = REFRESH_TITLE,
    no_browser: Annotated[bool, typer.Option("--no-browser", help="Only print the address")] = False,
    api: Annotated[str, typer.Option(envvar="STRANDBOX_API", help="The Strandbox server")] = DEFAULT_API,
) -> None:
    """One-time Google sign-in of the agent's Google account, in a browser; gets a refresh token."""
    base = check_api(api)
    url = f"{base}/agent-login.html"
    typer.echo("Sign in with the AGENT's Google account (a dedicated account, not yours) at:")
    typer.echo(f"  {url}")
    if not no_browser:
        webbrowser.open(url)
    typer.echo(
        "The page shows a refresh token once. Paste it here (input hidden), or press Enter to store it yourself."
    )
    token = getpass.getpass("Refresh token: ").strip()
    if not token:
        _hint_storage(pass_vault or "<vault>", "STRANDBOX_GOOGLE_REFRESH", title)
        return
    try:
        tokens = WorkerTokenProvider(token, base)
        email = GDriveAdapter(tokens).account()["email"]
    except (GoogleAuthError, DriveApiError, StorageAccessError) as e:
        raise typer.BadParameter(f"the token does not work: {e}") from None
    typer.echo(f"The token works: Google account {email}. Invite this address to your lists in the web app.")
    if pass_vault:
        store_in_pass(pass_vault, title, token)
        typer.echo(f'Stored in Proton Pass: vault "{pass_vault}", item "{title}". Declare it in fnox.toml:')
        typer.echo("")
        typer.echo(f"  {fnox_snippet(pass_vault, 'STRANDBOX_GOOGLE_REFRESH', title)}")
    else:
        _hint_storage("<vault>", "STRANDBOX_GOOGLE_REFRESH", title)


@agent_app.command("whoami")
def agent_whoami() -> None:
    """Member id, device id, fingerprint (six words) and the agent's Google account. No secret."""
    a = agent_mod.Agent.from_env()
    ident = a.me.identity
    _print(
        {
            "member_id": ident.member_id,
            "device_id": a.me.device.device_id,
            "fingerprint": fingerprint(ident.ed_pub, ident.age_recipient),
            "google_account": a.adapter.account()["email"],
            "home": str(a.home),
        }
    )


@agent_app.command("join")
def agent_join(
    folder: Annotated[str, typer.Argument(help="Drive folder link or id of a list shared with the agent's account")],
    alias: Annotated[str | None, typer.Option(help="A local short name for this list")] = None,
) -> None:
    """Opens a list as an invitee: writes the agent's member document, then waits for admission."""
    a = agent_mod.Agent.from_env()
    with a.lock():
        e = a.open(folder)
        ref = a.remember(e.folder.id, e.list_id, alias)
    ident = a.me.identity
    for mid in a.admitted:
        typer.echo(f"Admitted automatically: {e.email_of(mid) or mid}")
    if e.has_key():
        typer.echo(f"active member of {e.list_name()!r} (folder {ref.folder_id})")
        return
    typer.echo(f"pending admission (folder {ref.folder_id})")
    typer.echo(f"member id:   {ident.member_id}")
    typer.echo("fingerprint: " + " ".join(fingerprint(ident.ed_pub, ident.age_recipient)))
    typer.echo("Ask a member to admit the agent in the web app with these six words (Members → pending → admit).")


@agent_app.command("lists")
def agent_lists() -> None:
    """The lists this agent has joined (local index: folder id, list id, alias)."""
    _print([r.as_dict() for r in agent_mod.load_lists(agent_mod.default_home())])


def main() -> None:
    """Console entry point: expected failures are printed as one line instead of a traceback."""
    try:
        app()
    except (
        AgentConfigError,
        AgentSecretError,
        GoogleAuthError,
        DriveApiError,
        ValueError,
        PermissionError,
        StorageAccessError,
        StorageConflictError,
        StorageNotFoundError,
    ) as e:
        typer.echo(f"error: {e}", err=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
