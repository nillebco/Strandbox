"""Operations API for an agent: each call = one Yjs transaction = one signed log line."""

from typing import Any

from strandbox.engine import ListEngine

from . import doc as ops


class TaskList:
    def __init__(self, engine: ListEngine):
        self.engine = engine

    def create(self, title: str, **fields: Any) -> str:
        out: dict[str, str] = {}

        def fn(d: Any) -> None:
            out["id"] = ops.create_task(d, title, **fields)

        self.engine.transact(fn)
        return out["id"]

    def set(self, task_id: str, field: str, value: Any) -> bool:
        if field not in ops.FIELDS:
            raise ValueError(f"unknown field: {field}")
        return self.engine.transact(lambda d: ops.set_field(d, task_id, field, value))

    def done(self, task_id: str, value: bool = True) -> bool:
        return self.engine.transact(lambda d: ops.done(d, task_id, value))

    def delete(self, task_id: str) -> bool:
        return self.engine.transact(lambda d: ops.delete(d, task_id))

    def tasks(self, include_deleted: bool = False) -> dict[str, dict[str, Any]]:
        t = self.engine.state()["tasks"]
        return {k: v for k, v in t.items() if include_deleted or not v.get("deleted")}
