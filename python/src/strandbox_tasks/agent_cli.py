"""strandbox: set up a headless agent member for task lists on Google Drive (docs/proposals/0007-python-agent.md).

    strandbox agent setup       everything at once (key, Google sign-in, fnox.toml, Claude Code, next steps)
    strandbox agent init        create the agent identity; prints the secret once (or stores it with pass-cli)
    strandbox login             Google sign-in for the agent, in a browser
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
from pathlib import Path
from typing import Annotated, Any

import typer

from strandbox.agent_secret import AgentSecretError, decode_agent_secret, encode_agent_secret, generate_agent_secret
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


def _pass_cli() -> str:
    exe = shutil.which("pass-cli")
    if exe is None:
        raise typer.BadParameter("pass-cli is not installed (https://proton.me/download/pass-cli)")
    return exe


def store_in_pass(vault: str, title: str, secret: str, replace: bool = False) -> None:
    """Creates a Proton Pass note holding `secret`, passed on stdin (`--from-template -`), never in argv.
    With `replace`, an existing item of that title is moved to the trash first."""
    exe = _pass_cli()
    if replace:
        subprocess.run(  # noqa: S603
            [exe, "item", "trash", "--vault-name", vault, "--item-title", title], capture_output=True, check=False
        )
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


def read_from_pass(vault: str, title: str) -> str | None:
    """The note of a Proton Pass item, read into this process only (never printed); None if there is none."""
    r = subprocess.run(  # noqa: S603
        [_pass_cli(), "item", "view", "--vault-name", vault, "--item-title", title, "--field", "note"],
        capture_output=True,
        text=True,
        check=False,
    )
    value = (r.stdout or "").strip()
    return value if r.returncode == 0 and value and not value.lower().startswith("error") else None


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


MODES = ("dedicated", "own")
ModeOpt = Annotated[
    str,
    typer.Option(
        "--google-account",
        help="dedicated: the agent's own Google account (sees only lists shared with it). "
        "own: your account, limited to the list folders you choose (drive.file).",
    ),
]


def _tokens(token: str, api: str) -> WorkerTokenProvider:
    return WorkerTokenProvider(token, api)


def _adapter(tokens: WorkerTokenProvider) -> GDriveAdapter:
    return GDriveAdapter(tokens)


def obtain_refresh_token(base: str, mode: str, no_browser: bool) -> str:
    url = f"{base}/agent-login.html" + ("?mode=own" if mode == "own" else "")
    if mode == "own":
        typer.echo("Sign in with YOUR Google account, then choose the list folders the agent may use, at:")
    else:
        typer.echo("Sign in with the AGENT's Google account (a dedicated account, not yours) at:")
    typer.echo(f"  {url}")
    if not no_browser:
        webbrowser.open(url)
    typer.echo("The page shows a refresh token once. Paste it here (input hidden), or press Enter to skip.")
    return getpass.getpass("Refresh token: ").strip()


def check_refresh_token(token: str, base: str, mode: str) -> tuple[str, WorkerTokenProvider]:
    """The Google address behind the token; refuses a token whose scope does not match the mode."""
    try:
        tokens = _tokens(token, base)
        email = _adapter(tokens).account()["email"]
    except (GoogleAuthError, DriveApiError, StorageAccessError) as e:
        raise typer.BadParameter(f"the token does not work: {e}") from None
    if (mode == "own") != tokens.file_scoped:
        want = "limited to chosen folders (own)" if mode == "own" else "full Drive access (dedicated)"
        raise typer.BadParameter(f"this token does not have the access the mode needs: {want}; sign in again")
    return email, tokens


def _check_mode(mode: str) -> str:
    if mode not in MODES:
        raise typer.BadParameter("--google-account must be 'dedicated' or 'own'")
    return mode


@app.command()
def login(
    pass_vault: VaultOpt = None,
    title: Annotated[str, typer.Option(help="Title of the Proton Pass item")] = REFRESH_TITLE,
    google_account: ModeOpt = "dedicated",
    no_browser: Annotated[bool, typer.Option("--no-browser", help="Only print the address")] = False,
    api: Annotated[str, typer.Option(envvar="STRANDBOX_API", help="The Strandbox server")] = DEFAULT_API,
) -> None:
    """Google sign-in for the agent, in a browser; gets a refresh token (advanced: `agent setup` does it all)."""
    mode = _check_mode(google_account)
    base = check_api(api)
    token = obtain_refresh_token(base, mode, no_browser)
    if not token:
        _hint_storage(pass_vault or "<vault>", "STRANDBOX_GOOGLE_REFRESH", title)
        return
    email, _ = check_refresh_token(token, base, mode)
    typer.echo(f"The token works: Google account {email}.")
    if pass_vault:
        store_in_pass(pass_vault, title, token, replace=read_from_pass(pass_vault, title) is not None)
        typer.echo(f'Stored in Proton Pass: vault "{pass_vault}", item "{title}". Declare it in fnox.toml:')
        typer.echo("")
        typer.echo(f"  {fnox_snippet(pass_vault, 'STRANDBOX_GOOGLE_REFRESH', title)}")
    else:
        _hint_storage("<vault>", "STRANDBOX_GOOGLE_REFRESH", title)


# ------------------------------------------------------------------ one-command setup

DEFAULT_FNOX = Path("~/.config/strandbox/fnox.toml")


def fnox_toml(vault: str) -> str:
    return (
        "# Strandbox agent secrets: names only, the values stay in Proton Pass (resolved by fnox at run time)\n"
        "[providers.protonpass]\n"
        'type = "proton-pass"\n'
        f'vault = "{vault}"\n\n'
        "[secrets]\n"
        f"{fnox_snippet(vault, 'STRANDBOX_AGENT_KEY', KEY_TITLE)}\n"
        f"{fnox_snippet(vault, 'STRANDBOX_GOOGLE_REFRESH', REFRESH_TITLE)}\n"
    )


def mcp_command(fnox_path: Path) -> list[str]:
    """The command line Claude Code runs: fnox puts the secrets in the server's environment."""
    script = Path(sys.executable).parent / "strandbox-mcp"
    server = [str(script)] if script.exists() else ["uv", "run", "--frozen", "--quiet", "strandbox-mcp"]
    return ["fnox", "-c", str(fnox_path), "exec", "--", *server]


@agent_app.command("setup")
def agent_setup(
    pass_vault: Annotated[str, typer.Option("--pass-vault", help="Proton Pass vault for the two secrets")],
    google_account: ModeOpt = "dedicated",
    force: Annotated[bool, typer.Option("--force", help="New agent key and new Google sign-in")] = False,
    fnox_file: Annotated[Path, typer.Option("--fnox-file", help="fnox config to write if absent")] = DEFAULT_FNOX,
    no_browser: Annotated[bool, typer.Option("--no-browser", help="Only print the sign-in address")] = False,
    api: Annotated[str, typer.Option(envvar="STRANDBOX_API", help="The Strandbox server")] = DEFAULT_API,
) -> None:
    """Everything at once: agent key and Google sign-in into Proton Pass, fnox.toml, Claude Code, next steps.

    Re-running reuses what exists (unless --force)."""
    mode = _check_mode(google_account)
    base = check_api(api)
    # 1. the agent key
    existing = None if force else read_from_pass(pass_vault, KEY_TITLE)
    if existing is not None:
        try:
            secret = decode_agent_secret(existing)
        except AgentSecretError:
            raise typer.BadParameter(
                f'the Proton Pass item "{KEY_TITLE}" is not a Strandbox agent key; rerun with --force'
            ) from None
        typer.echo(f"1. Agent key: reused (member {secret.identity.member_id}).")
    else:
        secret = generate_agent_secret()
        store_in_pass(pass_vault, KEY_TITLE, encode_agent_secret(secret), replace=force)
        typer.echo(f'1. Agent key: created and stored in Proton Pass ("{pass_vault}" / "{KEY_TITLE}").')
    # 2. the Google refresh token
    email = ""
    tokens: WorkerTokenProvider | None = None
    old = None if force else read_from_pass(pass_vault, REFRESH_TITLE)
    if old is not None:
        try:
            email, tokens = check_refresh_token(old, base, mode)
            typer.echo(f"2. Google sign-in: reused ({email}).")
        except typer.BadParameter as e:
            typer.echo(f"2. Google sign-in: the stored token cannot be used ({e.message}); signing in again.")
    if tokens is None:
        token = obtain_refresh_token(base, mode, no_browser)
        if not token:
            raise typer.BadParameter("no refresh token given: run `strandbox agent setup` again when you have it")
        email, tokens = check_refresh_token(token, base, mode)
        store_in_pass(pass_vault, REFRESH_TITLE, token, replace=force or old is not None)
        typer.echo(f'2. Google sign-in: {email}, stored in Proton Pass ("{pass_vault}" / "{REFRESH_TITLE}").')
    # 3. fnox.toml
    path = fnox_file.expanduser()
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(fnox_toml(pass_vault), "utf-8")
        typer.echo(f"3. fnox: wrote {path}.")
    elif all(n in path.read_text("utf-8") for n in ("STRANDBOX_AGENT_KEY", "STRANDBOX_GOOGLE_REFRESH")):
        typer.echo(f"3. fnox: {path} already declares both secrets.")
    else:
        typer.echo(f"3. fnox: {path} exists; add these lines to it:")
        typer.echo("")
        typer.echo(fnox_toml(pass_vault))
    # 4. Claude Code
    claude = shutil.which("claude")
    if claude is None:
        typer.echo("4. Claude Code: `claude` not found; see the README for the MCP configuration.")
    elif subprocess.run([claude, "mcp", "get", "strandbox"], capture_output=True, check=False).returncode == 0:  # noqa: S603
        typer.echo("4. Claude Code: the strandbox MCP server is already registered.")
    elif typer.confirm("4. Register the strandbox MCP server in Claude Code?", default=False):
        r = subprocess.run(  # noqa: S603
            [claude, "mcp", "add", "strandbox", "--", *mcp_command(path)], capture_output=True, text=True, check=False
        )
        typer.echo("   registered." if r.returncode == 0 else f"   `claude mcp add` failed: {(r.stderr or '').strip()}")
    # 5. lists and next steps
    typer.echo("")
    if mode == "dedicated":
        typer.echo("Next: in the Strandbox app, open a list → Members → invite")
        typer.echo(f"  {email}")
        typer.echo("then run (the agent is admitted automatically once it has joined):")
        typer.echo(f"  fnox -c {path} exec -- uv run strandbox agent join <folder link>")
        return
    a = agent_mod.Agent(secret, _adapter(tokens), agent_mod.default_home(), tokens)
    lists, unreadable = a.adapter.list_folders()
    joined: list[str] = []
    with a.lock():
        for fid in lists:
            try:
                e = a.open(fid)
                joined.append(
                    f"  {'member' if e.has_key() else 'waiting'}: https://drive.google.com/drive/folders/{fid}"
                )
            except (StorageAccessError, StorageNotFoundError, ValueError) as err:
                joined.append(f"  cannot join {fid}: {err}")
    if joined:
        typer.echo("Lists the agent joined:")
        typer.echo("\n".join(joined))
        typer.echo(
            "Next: open each list in the Strandbox app. The agent is admitted automatically in lists you were invited "
            "to; in lists you created, click 'Admit my agent' under Members. Nothing to invite."
        )
    else:
        typer.echo("No list found. Run `strandbox login --google-account own` again and choose your list folders.")
    for fid in unreadable:
        typer.echo(
            f"Note: folder {fid} shows no readable list: Drive may not extend the folder you chose to files other "
            "people created in it (docs/TESTING-google-drive.md, V6). Use --google-account dedicated for such lists."
        )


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
