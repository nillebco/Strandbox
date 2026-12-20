"""The headless agent runtime for task lists on Google Drive (docs/proposals/0007-python-agent.md).

Secrets come from the environment only (filled at run time by a secret manager such as fnox + Proton Pass):

- `STRANDBOX_AGENT_KEY`      the agent secret (identity + device key), see `strandbox.agent_secret`;
- `STRANDBOX_GOOGLE_REFRESH` the Google refresh token of the agent's Google account (`strandbox login`);
- `STRANDBOX_API`            optional, the Worker's origin (default https://strandbox.app);
- `STRANDBOX_HOME`           optional, the agent home (default $XDG_STATE_HOME/strandbox-agent);
- `STRANDBOX_DRIVE_ATTESTATION=0` optional, do not trust Drive's lastModifyingUser (fingerprints only).

The home holds no secret and no decrypted content: per list, the local copy of signed lines (ciphertext and
digests), the last downloaded storage content of the files the engine reads (`fc/`: signed or encrypted, as in the
web app's local store), `list.json` and the list's Drive directory ids, so that a run downloads only what changed;
plus a lock file and `lists.json` (folder id, list id, optional alias of each joined list).
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from strandbox.agent_secret import AgentSecret, decode_agent_secret
from strandbox.engine import ListEngine, Me
from strandbox.google_auth import DEFAULT_API, GoogleAuthError, WorkerTokenProvider
from strandbox.storage import FileStore, StorageAccessError, StorageNotFoundError
from strandbox.storage_gdrive import DriveApiError, GDriveAdapter, Transport, parse_folder_id

from .doc import TASKS_APP

__all__ = ["Agent", "AgentConfigError", "DriveApiError", "GoogleAuthError", "ListRef", "default_home", "load_lists"]


class AgentConfigError(ValueError):
    pass


def default_home(env: Mapping[str, str] = os.environ) -> Path:
    if env.get("STRANDBOX_HOME"):
        return Path(env["STRANDBOX_HOME"]).expanduser()
    state = env.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(state).expanduser() / "strandbox-agent"


def require(env: Mapping[str, str], name: str, hint: str) -> str:
    v = env.get(name, "").strip()
    if not v:
        raise AgentConfigError(f"{name} is not set: {hint}")
    return v


@dataclass
class ListRef:
    folder_id: str
    list_id: str
    alias: str | None
    joined: str

    def as_dict(self) -> dict[str, Any]:
        return {"folder_id": self.folder_id, "list_id": self.list_id, "alias": self.alias, "joined": self.joined}


# in each list's store: the Drive directory ids of the list (adapter cache, no content)
DIRS_KEY = "cache/gdrive-dirs.json"

DRIVE_FILE_REFUSED = (
    "folder {folder}: Google Drive does not give this agent the files other members wrote in this list. It uses your "
    "Google account with access limited to the folders you chose (drive.file), and Drive does not extend that access "
    "to files created by other people in a chosen folder. Use a dedicated Google account for the agent instead "
    "(`strandbox agent setup --google-account dedicated`); see docs/TESTING-google-drive.md (V6)."
)


def load_lists(home: Path) -> list[ListRef]:
    """The local index of joined lists (no secret, no decrypted content)."""
    p = home / "lists.json"
    if not p.is_file():
        return []
    raw = json.loads(p.read_text("utf-8"))
    return [ListRef(x["folder_id"], x["list_id"], x.get("alias"), x.get("joined", "")) for x in raw.get("lists", [])]


def me_active(e: ListEngine) -> bool:
    return e.me.identity.member_id in e.report().active


class Agent:
    """One agent member on one machine. Every open-sync-write cycle runs under `with agent.lock():`."""

    _thread_lock = threading.Lock()

    def __init__(
        self, secret: AgentSecret, adapter: GDriveAdapter, home: Path, tokens: WorkerTokenProvider | None = None
    ):
        self.me = Me(secret.identity, secret.device)
        self.adapter = adapter
        self.home = home
        self.tokens = tokens
        # members admitted automatically by the last open() (invited, and Drive attests account and address)
        self.admitted: list[str] = []

    def __repr__(self) -> str:
        return f"Agent(member_id={self.me.identity.member_id!r})"

    @classmethod
    def from_env(
        cls,
        env: Mapping[str, str] = os.environ,
        drive_transport: Transport | None = None,
        worker_transport: Transport | None = None,
    ) -> Agent:
        secret = decode_agent_secret(
            require(env, "STRANDBOX_AGENT_KEY", "create one with `strandbox agent init` and provide it through fnox")
        )
        refresh = require(env, "STRANDBOX_GOOGLE_REFRESH", "get one with `strandbox login` and provide it through fnox")
        tokens = WorkerTokenProvider(refresh, env.get("STRANDBOX_API") or DEFAULT_API, worker_transport)
        adapter = GDriveAdapter(
            tokens, transport=drive_transport, attestation=env.get("STRANDBOX_DRIVE_ATTESTATION") != "0"
        )
        return cls(secret, adapter, default_home(env), tokens)

    # ------------------------------------------------------------------ local state

    @contextmanager
    def lock(self) -> Iterator[None]:
        """One writer per device (proposal 0007 § 1): an exclusive lock shared by the CLI and the MCP server."""
        self.home.mkdir(parents=True, exist_ok=True)
        with self._thread_lock, open(self.home / "agent.lock", "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(f, fcntl.LOCK_UN)

    def _index_path(self) -> Path:
        return self.home / "lists.json"

    def lists(self) -> list[ListRef]:
        return load_lists(self.home)

    def _save_lists(self, refs: list[ListRef]) -> None:
        self.home.mkdir(parents=True, exist_ok=True)
        tmp = self._index_path().with_suffix(".tmp")
        tmp.write_text(json.dumps({"v": 1, "lists": [r.as_dict() for r in refs]}, indent=1), "utf-8")
        os.replace(tmp, self._index_path())

    def remember(self, folder_id: str, list_id: str, alias: str | None = None) -> ListRef:
        refs = self.lists()
        cur = next((r for r in refs if r.folder_id == folder_id), None)
        if cur is None:
            cur = ListRef(folder_id, list_id, alias, datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"))
            refs.append(cur)
        elif alias is not None:
            cur.alias = alias
        if alias is not None and any(r.alias == alias and r.folder_id != folder_id for r in refs):
            raise AgentConfigError(f"the alias {alias!r} is already used by another list")
        self._save_lists(refs)
        return cur

    def resolve(self, ref: str) -> str:
        """A folder id from a folder link or id, a list id or an alias of a joined list."""
        ref = ref.strip()
        for r in self.lists():
            if ref in (r.alias, r.list_id, r.folder_id):
                return r.folder_id
        fid = parse_folder_id(ref)
        if fid is None:
            raise AgentConfigError(f"unknown list: {ref!r} (a Drive folder link or id, a list id or an alias)")
        return fid

    def _file_scoped(self) -> bool:
        try:
            return bool(self.tokens and self.tokens.file_scoped)
        except GoogleAuthError:
            return False

    # ------------------------------------------------------------------ lists

    def _rename_legacy_folder(self, e: ListEngine) -> None:
        """Folders the agent's account owns that still carry an old Strandbox name (which showed the list name) get
        the neutral `Strandbox · <list code>`, as the web app does (proposal 0003 § 7). Never fails the open."""
        names = [e.list_name(), str(e.state()["settings"].get("name") or "")]
        with contextlib.suppress(StorageAccessError, StorageNotFoundError, DriveApiError):
            self.adapter.rename_legacy_folder(e.folder, e.list_id, [n for n in names if n])

    def open(self, ref: str) -> ListEngine:
        """Opens (and syncs) a list; the first open writes the agent's member document. Call under `lock()`."""
        folder_id = self.resolve(ref)
        store = FileStore(self.home / "store" / "gdrive" / folder_id)
        folder = self.adapter.folder(folder_id)
        # Drive directory ids from the last run (ids only): the first listing then takes one round instead of four
        with contextlib.suppress(ValueError, TypeError, AttributeError):
            self.adapter.seed_dirs(folder, json.loads(store.get(DIRS_KEY) or b"{}"))
        try:
            e = ListEngine.open(self.adapter, folder, self.me, TASKS_APP, store=store, auto_upgrade=True)
        except StorageNotFoundError:
            if self._file_scoped():
                raise StorageAccessError(
                    f"folder {folder_id}: this agent uses your Google account with access limited to the folders you "
                    "chose (drive.file), and Drive shows it no list there. Choose the folder again: "
                    "`strandbox login --google-account own`."
                ) from None
            raise StorageNotFoundError(
                f"folder {folder_id}: not found, or not shared with the agent's Google account"
            ) from None
        except ValueError as err:
            if self._file_scoped() and "creator's member document not found" in str(err):
                raise StorageAccessError(DRIVE_FILE_REFUSED.format(folder=folder_id)) from None
            raise
        dirs = json.dumps(self.adapter.known_dirs(folder), sort_keys=True).encode()
        if store.get(DIRS_KEY) != dirs:
            store.put(DIRS_KEY, dirs)
        if e.has_key() and self._file_scoped() and not all(e.identity_known(m) for m in e.report().active):
            # members whose documents Drive hides from a drive.file token: the files others wrote are out of reach
            raise StorageAccessError(DRIVE_FILE_REFUSED.format(folder=folder_id))
        if e.has_key():
            self._rename_legacy_folder(e)
        self.admitted = []
        if e.has_key() and me_active(e) and any(p.admissible for p in e.report().pending):
            self.admitted = e.admit_pending()  # automatic admission, as every client does (FORMAT.md § 8.5)
        known = next((r for r in self.lists() if r.folder_id == folder_id), None)
        if known is None or known.list_id != e.list_id:
            self.remember(folder_id, e.list_id)
        return e
