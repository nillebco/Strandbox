"""Google access tokens for a headless agent, refreshed through the Strandbox Worker (docs/proposals/0007 § 2).

The Worker (apps/worker, proposal 0005) holds the OAuth client secret; the agent holds a refresh token
(`STRANDBOX_GOOGLE_REFRESH`) and calls `POST <api>/api/google/refresh` as a non-browser client: no `Origin`,
`X-Strandbox-Client: agent`, plus the `X-Requested-With` header every route requires. The access token is kept in
memory until a minute before it expires. Neither token is ever logged or put in an error message or a URL.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.parse
from collections.abc import Callable

from .storage_gdrive import Transport, urllib_transport

DEFAULT_API = "https://strandbox.app"
AGENT_HEADERS = {
    "Content-Type": "application/json",
    "X-Requested-With": "XmlHttpRequest",
    "X-Strandbox-Client": "agent",
    "User-Agent": "strandbox-agent",
}
RELOGIN = "run `strandbox login` again"
SCOPE_DRIVE = "https://www.googleapis.com/auth/drive"
SCOPE_DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"


class GoogleAuthError(Exception):
    """The refresh token was refused, or the Worker could not be reached. The message holds no secret."""

    def __init__(self, message: str, permanent: bool = False):
        super().__init__(message)
        self.permanent = permanent


def check_api(api: str) -> str:
    """The refresh token is sent there: HTTPS only (plain HTTP only to localhost, for development)."""
    u = urllib.parse.urlsplit(api)
    local = u.hostname in ("localhost", "127.0.0.1")
    if not u.hostname or (u.scheme != "https" and not (u.scheme == "http" and local)) or u.path not in ("", "/"):
        raise GoogleAuthError("STRANDBOX_API must be an https:// origin such as https://strandbox.app", permanent=True)
    return f"{u.scheme}://{u.netloc}"


class WorkerTokenProvider:
    """A TokenProvider for GDriveAdapter: `provider(refresh)` returns an access token."""

    def __init__(
        self,
        refresh_token: str,
        api: str = DEFAULT_API,
        transport: Transport | None = None,
        clock: Callable[[], float] = time.time,
    ):
        if not refresh_token.strip():
            raise GoogleAuthError(f"STRANDBOX_GOOGLE_REFRESH is empty: {RELOGIN}", permanent=True)
        self._refresh_token = refresh_token.strip()
        self._api = check_api(api)
        self._send = transport or urllib_transport(timeout=30.0)
        self._clock = clock
        self._token: str | None = None
        self._expires = 0.0
        self.scopes: set[str] = set()  # as granted, from the last refresh
        # the engine downloads from several threads: one refresh at a time, the others reuse its token
        self._lock = threading.Lock()

    def __repr__(self) -> str:
        return f"WorkerTokenProvider(api={self._api!r})"

    def __call__(self, refresh: bool = False) -> str:
        """The access token, kept in memory until a minute before it expires (one Worker call per process and hour).
        `refresh` (after a 401) asks for a new one."""
        stale = self._token
        with self._lock:
            # after a 401, a token another thread already replaced is the fresh one
            if (refresh and self._token == stale) or self._token is None or self._clock() >= self._expires:
                self._refresh()
            assert self._token is not None
            return self._token

    def revoke(self) -> None:
        """Revokes the refresh token at Google (through the Worker)."""
        self._post("revoke", {"token": self._refresh_token})

    def _post(self, route: str, body: dict[str, str]) -> dict[str, object]:
        try:
            res = self._send("POST", f"{self._api}/api/google/{route}", dict(AGENT_HEADERS), json.dumps(body).encode())
        except OSError:
            raise GoogleAuthError(f"cannot reach {self._api} to refresh the Google token") from None
        try:
            parsed = json.loads(res.body or b"{}")
        except ValueError:
            parsed = {}
        out = parsed if isinstance(parsed, dict) else {}
        if res.status == 200:
            return out
        code = out.get("error") if isinstance(out.get("error"), str) else ""
        if code in ("invalid_grant", "invalid_client", "unauthorized_client"):
            raise GoogleAuthError(
                f"Google refused the refresh token ({code}): it was revoked, or it expired (an app in OAuth "
                f"Testing mode gets 7-day refresh tokens); {RELOGIN}",
                permanent=True,
            )
        if res.status == 403:
            raise GoogleAuthError(
                f"{self._api} refused the agent's request ({code or res.status}): the server may not accept agent "
                "clients yet",
                permanent=True,
            )
        if res.status == 503 and code == "not_configured":
            raise GoogleAuthError(f"{self._api} has no Google sign-in configured", permanent=True)
        raise GoogleAuthError(f"the Google token refresh failed ({code or res.status}); try again later")

    def _refresh(self) -> None:
        out = self._post("refresh", {"refresh_token": self._refresh_token})
        token = out.get("access_token")
        expires = out.get("expires_in")
        if not isinstance(token, str) or not token or not isinstance(expires, int | float) or expires <= 0:
            raise GoogleAuthError("the Google token refresh returned an unexpected answer; try again later")
        self._token = token
        self._expires = self._clock() + max(float(expires) - 60, 0)
        scope = out.get("scope")
        if isinstance(scope, str):
            self.scopes = set(scope.split())

    @property
    def file_scoped(self) -> bool:
        """The token only reaches the files the user picked or the app created (drive.file, proposal 0007 § 2)."""
        if not self.scopes:
            self(False)
        return SCOPE_DRIVE not in self.scopes and SCOPE_DRIVE_FILE in self.scopes
