"""Generic Yjs helpers of the kernel (pycrdt). The kernel knows no application schema.

An application declares itself with an AppSpec: id, schema version, Y.Doc roots.
"""

import math
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

import pycrdt

from .jcs import canonicalize

RootKind = Literal["map", "array", "text"]
SETTINGS_ROOT = "settings"  # root reserved for the kernel: name, ntfy server and topic, epoch
_KINDS = {"map": pycrdt.Map, "array": pycrdt.Array, "text": pycrdt.Text}
_ID_RE = re.compile(r"^[a-z][a-z0-9._-]{0,63}$")


@dataclass(frozen=True)
class AppSpec:
    id: str
    schema: int
    roots: dict[str, RootKind] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not _ID_RE.match(self.id):
            raise ValueError("AppSpec: invalid id")
        if not isinstance(self.schema, int) or isinstance(self.schema, bool) or self.schema < 1:
            raise ValueError("AppSpec: invalid schema")
        if SETTINGS_ROOT in self.roots:
            raise ValueError(f'AppSpec: root "{SETTINGS_ROOT}" is reserved for the kernel')
        if any(k not in _KINDS for k in self.roots.values()):
            raise ValueError("AppSpec: unknown root kind")


def new_doc(app: AppSpec, client_id: int | None = None) -> pycrdt.Doc:
    d = pycrdt.Doc(client_id=client_id) if client_id is not None else pycrdt.Doc()
    settings_map(d)
    for name, kind in app.roots.items():
        d.get(name, type=_KINDS[kind])
    return d


def settings_map(doc: pycrdt.Doc) -> pycrdt.Map:
    return doc.get(SETTINGS_ROOT, type=pycrdt.Map)


def norm(v: Any) -> Any:
    """Yjs value → plain JSON. yrs reads Yjs numbers as floats: an integral float becomes an int again."""
    if isinstance(v, float) and math.isfinite(v) and v.is_integer():
        return int(v)
    if isinstance(v, (pycrdt.Map, pycrdt.Array, pycrdt.Text)):
        return norm(v.to_py())
    if isinstance(v, dict):
        return {k: norm(x) for k, x in v.items()}
    if isinstance(v, list):
        return [norm(x) for x in v]
    return v


def set_settings(doc: pycrdt.Doc, values: dict[str, Any]) -> None:
    m = settings_map(doc)
    with doc.transaction():
        for k, v in values.items():
            if norm(m.get(k)) != v:
                m[k] = v


def capture_update(doc: pycrdt.Doc, fn: Callable[[pycrdt.Doc], Any]) -> bytes | None:
    """Runs fn in a transaction and returns the Yjs update (v1), or None if it is empty."""
    parts: list[bytes] = []
    sub = doc.observe(lambda e: parts.append(bytes(e.update)))
    try:
        with doc.transaction(origin="local"):
            fn(doc)
    finally:
        doc.unobserve(sub)
    if not parts:
        return None
    return parts[0] if len(parts) == 1 else pycrdt.merge_updates(*parts)


def doc_state(doc: pycrdt.Doc, app: AppSpec) -> dict[str, Any]:
    """Generic JSON view: `settings` + every root declared by the application."""
    out: dict[str, Any] = {SETTINGS_ROOT: norm(settings_map(doc).to_py() or {})}
    for name, kind in app.roots.items():
        v = norm(doc.get(name, type=_KINDS[kind]).to_py())
        out[name] = v if v is not None else {"map": {}, "array": [], "text": ""}[kind]
    return out


def doc_state_json(doc: pycrdt.Doc, app: AppSpec) -> str:
    return canonicalize(doc_state(doc, app))


def apply_updates(doc: pycrdt.Doc, updates: list[bytes], app: AppSpec) -> None:
    """Applies Yjs updates in any order, convergently.

    Workaround for a defect observed with pycrdt 0.14.13 (yrs): when several updates are waiting
    for their dependencies (received out of order), some structs stay stuck and the final
    state differs (see REPORT.md). We re-apply the whole set (idempotent operation)
    until the state vector and the generic view are stable.
    """
    for u in updates:
        doc.apply_update(u)
    for _ in range(len(updates)):
        before = (doc.get_state(), doc_state_json(doc, app))
        for u in updates:
            doc.apply_update(u)
        if (doc.get_state(), doc_state_json(doc, app)) == before:
            break
