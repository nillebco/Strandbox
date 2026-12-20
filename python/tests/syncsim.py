"""Test helper: copies files between directories the way a desktop sync client would.

Each "machine" has its own copy of the list directory. `SyncClient.sync()` propagates, for every path,
the side that changed since the last sync; when both sides changed it keeps one and writes the other
as a conflict copy. Delays are simulated by simply not calling it; a half-synced file with `partial`.
"""

from pathlib import Path


def _files(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def _put(root: Path, rel: str, data: bytes) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)  # like a sync client: no rename dance, the file just appears with its content


class SyncClient:
    def __init__(self, a: Path, b: Path):
        self.a, self.b = a, b
        self.base: dict[str, bytes] = {}
        self.conflicts: list[str] = []
        self.inflight: dict[str, bytes] = {}  # what a download in progress has written so far
        self.stopped = False  # the folder is no longer shared between the two machines

    def sync(self, partial: dict[str, int] | None = None) -> None:
        """One pass. `partial` maps a path to the number of bytes that arrive this time (a download in progress)."""
        if self.stopped:
            return
        fa, fb = _files(self.a), _files(self.b)
        for rel in sorted(set(fa) | set(fb)):
            x, y, base = fa.get(rel), fb.get(rel), self.base.get(rel)
            part = self.inflight.pop(rel, None)
            if part is not None and y == part:
                y = base  # B still holds the half-downloaded file: not a change made on B
            elif part is not None and x == part:
                x = base
            if x == y:
                if x is not None:
                    self.base[rel] = x
                continue
            if partial and rel in partial:
                src, dst = (x, self.b) if y == base or y is None else (y, self.a)
                self.inflight[rel] = (src or b"")[: partial[rel]]
                _put(dst, rel, self.inflight[rel])
                continue  # base not updated: the rest arrives at the next pass
            if y == base or y is None:
                _put(self.b, rel, x or b"")
                self.base[rel] = x or b""
            elif x == base or x is None:
                _put(self.a, rel, y)
                self.base[rel] = y
            else:  # both sides changed: keep A's version, B's becomes a conflict copy on both sides
                stem, dot, ext = rel.rpartition(".")
                copy = f"{stem} (conflicted copy).{ext}" if dot else f"{rel} (conflicted copy)"
                for root in (self.a, self.b):
                    _put(root, rel, x)
                    _put(root, copy, y)
                self.base[rel] = x
                self.conflicts.append(copy)
