"""Tasks domain: Yjs model of the list (pycrdt) and operations API: create, set, done, delete.

An agent never writes Yjs by hand: it goes through these functions, each producing one transaction.
"""

from datetime import datetime
from typing import Any

import pycrdt

from strandbox.ids import ulid
from strandbox.ydoc import AppSpec, apply_updates, capture_update, doc_state, doc_state_json, norm
from strandbox.ydoc import new_doc as _new_doc

TASKS_APP = AppSpec("tasks", 1, {"tasks": "map"})

SCALAR_FIELDS = {"title", "done", "due", "priority", "order", "parent", "deleted"}
FIELDS = SCALAR_FIELDS | {"notes", "labels"}


def new_doc(client_id: int | None = None) -> pycrdt.Doc:
    return _new_doc(TASKS_APP, client_id)


def tasks_map(doc: pycrdt.Doc) -> pycrdt.Map:
    return doc.get("tasks", type=pycrdt.Map)


def _is_date(v: str) -> bool:
    try:
        datetime.fromisoformat(v.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _check(field: str, v: Any) -> None:
    ok = {
        "title": lambda: isinstance(v, str),
        "notes": lambda: isinstance(v, str),
        "done": lambda: isinstance(v, bool),
        "deleted": lambda: isinstance(v, bool),
        "due": lambda: v is None or (isinstance(v, str) and _is_date(v)),
        "priority": lambda: isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 3,
        "order": lambda: isinstance(v, str),
        "parent": lambda: v is None or isinstance(v, str),
        "labels": lambda: isinstance(v, list) and all(isinstance(x, str) for x in v),
    }.get(field)
    if ok is None or not ok():
        raise ValueError(f"invalid value for {field}")


def create_task(
    doc: pycrdt.Doc,
    title: str,
    *,
    notes: str = "",
    done: bool = False,
    due: str | None = None,
    priority: int = 0,
    order: str | None = None,
    parent: str | None = None,
    labels: list[str] | None = None,
    task_id: str | None = None,
) -> str:
    tid = task_id or ulid()
    values: dict[str, Any] = {
        "title": title,
        "done": done,
        "due": due,
        "priority": priority,
        "order": order if order is not None else tid,
        "parent": parent,
        "deleted": False,
    }
    for k, v in values.items():
        _check(k, v)
    _check("notes", notes)
    _check("labels", labels or [])
    with doc.transaction():
        t = pycrdt.Map()
        tasks_map(doc)[tid] = t
        for k, v in values.items():
            t[k] = v
        t["notes"] = pycrdt.Text(notes)
        t["labels"] = pycrdt.Array(list(labels or []))
    return tid


def _task(doc: pycrdt.Doc, tid: str) -> pycrdt.Map:
    tm = tasks_map(doc)
    if tid not in tm:
        raise KeyError(f"unknown task: {tid}")
    return tm[tid]


def set_field(doc: pycrdt.Doc, tid: str, field: str, value: Any) -> None:
    _check(field, value)
    t = _task(doc, tid)
    with doc.transaction():
        if field == "notes":
            txt = t["notes"]
            if str(txt) != value:
                txt.clear()
                txt.insert(0, value)
        elif field == "labels":
            arr = t["labels"]
            if arr.to_py() != value:
                del arr[0 : len(arr)]
                arr.extend(list(value))
        elif norm(t.get(field)) != value or type(norm(t.get(field))) is not type(value):
            t[field] = value


def done(doc: pycrdt.Doc, tid: str, value: bool = True) -> None:
    set_field(doc, tid, "done", value)


def delete(doc: pycrdt.Doc, tid: str) -> None:
    """Soft delete: the Y.Map is never removed."""
    set_field(doc, tid, "deleted", True)


def canonical_state(doc: pycrdt.Doc) -> dict[str, Any]:
    """Canonical JSON view of the state (compared between TS and Python, serialized with JCS)."""
    return doc_state(doc, TASKS_APP)


def canonical_state_json(doc: pycrdt.Doc) -> str:
    return doc_state_json(doc, TASKS_APP)


def apply_all(doc: pycrdt.Doc, updates: list[bytes]) -> None:
    apply_updates(doc, updates, TASKS_APP)


def list_tasks(doc: pycrdt.Doc, include_deleted: bool = False) -> list[dict[str, Any]]:
    """Materialized view: tasks sorted by `order` (then id), deleted ones excluded unless requested."""
    tasks = [{"id": tid, **t} for tid, t in canonical_state(doc)["tasks"].items()]
    return sorted(
        (t for t in tasks if include_deleted or not t.get("deleted")),
        key=lambda t: (t.get("order", ""), t["id"]),
    )


__all__ = ["TASKS_APP", "capture_update", "create_task", "set_field", "done", "delete", "list_tasks"]
