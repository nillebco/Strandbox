"""Format v2 membership state (FORMAT.md § 8). Mirrors packages/core/test/membership.test.ts."""

import json
import random

from hypothesis import given, settings
from hypothesis import strategies as st

from strandbox.keys import genesis_epoch_id, merge_epoch_id, remove_epoch_id
from strandbox.membership import EntryMeta, compute_membership
from strandbox.primitives import sha256_hex

L = "list"
G = genesis_epoch_id(L)
H = "0" * 64


class World:
    """Builds unsigned entries (compute_membership works on chain-valid entries)."""

    def __init__(self):
        self.metas: list[EntryMeta] = []
        self._seq: dict[str, int] = {}

    def add(self, by, epoch, op):
        device = f"d_{by.lower()}"
        seq = self._seq.get(device, 0) + 1
        self._seq[device] = seq
        entry = {"v": 2, "seq": seq, "prev": H, "ts": "", "epoch": epoch, "by": by, "sig": "", **op}
        m = EntryMeta(entry, device, sha256_hex(f"{device}:{seq}".encode()))
        self.metas.append(m)
        return m

    def seen(self, up_to=None):
        h = {}
        for m in self.metas if up_to is None else up_to:
            h[m.device] = [max(h.get(m.device, [0])[0], m.entry["seq"]), H]
        return h

    def remove(self, by, epoch, member, seen=None):
        view = dict(self.seen() if seen is None else seen)
        view.pop(f"d_{by.lower()}", None)
        meta = self.add(by, epoch, {"op": "remove", "member": member, "seen": view, "cutoff": {}})
        return meta, remove_epoch_id(L, epoch, meta.hash)

    def merge(self, by, heads):
        return self.add(by, merge_epoch_id(L, heads), {"op": "merge", "parents": sorted(heads)})

    def state(self, metas=None):
        return compute_membership(L, "A", self.metas if metas is None else metas)


def members(s, epoch=None):
    return sorted(s.nodes[epoch or s.current].members)


def summary(s):
    nodes = sorted([n.id, sorted(n.members), sorted(n.removed)] for n in s.nodes.values())
    return json.dumps({"heads": s.heads, "current": s.current, "ignored": sorted(s.ignored), "nodes": nodes})


def family():
    w = World()
    for m in ("B", "C", "D"):
        w.add("A", G, {"op": "admit", "member": m})
    return w


def test_concurrent_removals_merge_applies_union_of_removals():
    w = family()
    view = w.seen()
    _, e1 = w.remove("A", G, "C", view)
    _, e2 = w.remove("B", G, "D", view)
    s = w.state()
    assert s.heads == sorted([e1, e2]) and s.current is None
    assert members(s, e1) == ["A", "B", "D"] and members(s, e2) == ["A", "B", "C"]
    w.merge("A", [e1, e2])
    w.merge("B", [e1, e2])  # concurrent merge: the same epoch
    s = w.state()
    assert s.current == merge_epoch_id(L, [e1, e2]) and s.heads == [s.current]
    assert members(s) == ["A", "B"]
    w.merge("C", [e1, e2])
    w.add("A", s.current, {"op": "admit", "member": "C"})
    assert members(w.state()) == ["A", "B"]


def test_merges_of_different_head_sets_converge():
    w = family()
    w.add("A", G, {"op": "admit", "member": "E"})
    view = w.seen()
    _, e1 = w.remove("A", G, "C", view)
    _, e2 = w.remove("B", G, "D", view)
    w.merge("A", [e1, e2])
    _, e3 = w.remove("E", G, "C", view)
    s = w.state()
    assert s.heads == sorted([merge_epoch_id(L, [e1, e2]), e3])
    w.merge("B", s.heads)
    s = w.state()
    assert len(s.heads) == 1 and members(s) == ["A", "B", "E"]


def test_late_entries_of_a_removed_member():
    w = family()
    _, e = w.remove("A", G, "B")
    w.add("B", G, {"op": "admit", "member": "P"})  # back-dated, beyond the removal's view
    _, late = w.remove("B", G, "C", {})  # B lies about what it saw
    s = w.state()
    assert s.current == e and late in s.ignored
    assert members(s) == ["A", "C", "D"] and "P" in members(s, G)
    _, e2 = w.remove("C", e, "D")  # the void entry cuts nothing
    assert w.state().current == e2 and members(w.state()) == ["A", "C"]
    w.add("A", e2, {"op": "admit", "member": "B"})  # no re-admission
    assert members(w.state()) == ["A", "C"]


def test_mutual_removal_senior_wins_and_ring():
    for lie in (False, True):
        w = family()
        view = w.seen()
        _, ea = w.remove("A", G, "B", view)
        _, eb = w.remove("B", G, "A", {} if lie else view)
        s = w.state()
        assert eb in s.ignored and s.current == ea and members(s) == ["A", "C", "D"]
    w = family()
    view = w.seen()
    _, ec = w.remove("C", G, "B", view)
    _, eb = w.remove("B", G, "C", view)
    s = w.state()
    assert s.current == eb and ec in s.ignored
    w = family()
    view = w.seen()
    _, ea = w.remove("A", G, "B", view)
    _, eb = w.remove("B", G, "C", view)
    _, ec = w.remove("C", G, "A", view)
    s = w.state()
    assert s.ignored == {eb} and s.heads == sorted([ea, ec])


step = st.tuples(
    st.integers(0, 4),
    st.integers(0, 4),
    st.sampled_from(["admit", "remove", "merge", "stale"]),
    st.integers(0, 9),
    st.integers(0, 3),
)


@settings(max_examples=200, deadline=None)
@given(st.lists(step, max_size=14), st.randoms(use_true_random=False))
def test_state_does_not_depend_on_reading_order(steps, rnd: random.Random):
    names = ["A", "B", "C", "D", "E"]
    w = World()
    for m in ("B", "C"):
        w.add("A", G, {"op": "admit", "member": m})
    for by, target, kind, at, lag in steps:
        s = w.state()
        ids = list(s.nodes)
        epoch = ids[at % len(ids)] if kind == "stale" else s.heads[at % len(s.heads)]
        if kind == "merge":
            if len(s.heads) > 1:
                w.merge(names[by], s.heads)
        elif kind == "admit":
            w.add(names[by], epoch, {"op": "admit", "member": names[target]})
        else:
            w.remove(names[by], epoch, names[target], w.seen(w.metas[: max(0, len(w.metas) - lag)]))
    ref = summary(w.state())
    shuffled = list(w.metas)
    rnd.shuffle(shuffled)
    assert summary(w.state(shuffled)) == ref
    assert summary(w.state(list(reversed(w.metas)))) == ref
