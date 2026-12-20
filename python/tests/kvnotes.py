"""Minimal second domain, used only by tests: a key/value notebook plus a journal.

It proves the kernel is generic (same engine, different schema). TS counterpart: packages/simulation/src/kv.ts.
"""

import pycrdt

from strandbox.ydoc import AppSpec

KV_APP = AppSpec("kvnotes", 1, {"entries": "map", "journal": "array"})


def kv_put(doc: pycrdt.Doc, key: str, value: str) -> None:
    m = doc.get("entries", type=pycrdt.Map)
    if m.get(key) != value:
        m[key] = value


def kv_remove(doc: pycrdt.Doc, key: str) -> None:
    m = doc.get("entries", type=pycrdt.Map)
    if key in m:
        del m[key]


def kv_append(doc: pycrdt.Doc, line: str) -> None:
    doc.get("journal", type=pycrdt.Array).append(line)
