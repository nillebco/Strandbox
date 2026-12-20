"""RFC 8785 (JCS) JSON canonicalization, restricted to integers (as on the TypeScript side)."""

from typing import Any

import rfc8785

MAX_SAFE = 2**53 - 1


def _check(v: Any, path: str) -> None:
    if v is None or isinstance(v, (str, bool)):
        return
    if isinstance(v, int):
        if abs(v) > MAX_SAFE:
            raise ValueError(f"JCS: integer out of range at {path}")
        return
    if isinstance(v, float):
        raise ValueError(f"JCS: non-integer number not allowed at {path}")
    if isinstance(v, list):
        for i, x in enumerate(v):
            _check(x, f"{path}[{i}]")
        return
    if isinstance(v, dict):
        for k, x in v.items():
            if not isinstance(k, str):
                raise ValueError(f"JCS: non-string key at {path}")
            _check(x, f"{path}.{k}")
        return
    raise ValueError(f"JCS: unsupported type at {path}")


def canonical_bytes(v: Any) -> bytes:
    _check(v, "$")
    return rfc8785.dumps(v)


def canonicalize(v: Any) -> str:
    return canonical_bytes(v).decode("utf-8")
