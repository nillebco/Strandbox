"""Format v2 membership state with an owner role (FORMAT.md § 8). Mirrors packages/core/test/membership.test.ts."""

import json
import random

from hypothesis import given, settings
from hypothesis import strategies as st

from strandbox.keys import genesis_epoch_id, merge_epoch_id, rotate_epoch_id
from strandbox.membership import NOT_OWNER, OWNER_CANNOT_LEAVE, EntryMeta, compute_membership, invite_digest
from strandbox.primitives import sha256_hex
from strandbox.v3 import email_digest

L = "list"
G = genesis_epoch_id(L)
H = "0" * 64


class World:
    """Builds unsigned entries (compute_membership works on chain-valid entries)."""

    def __init__(self):
        self.metas: list[EntryMeta] = []
        self._seq: dict[str, int] = {}

    def add(self, by, op, epoch=G, dev=""):
        device = f"d_{by.lower()}{dev}"
        seq = self._seq.get(device, 0) + 1
        self._seq[device] = seq
        entry = {"v": 2, "seq": seq, "prev": H, "ts": "", "epoch": epoch, "by": by, "sig": "", **op}
        m = EntryMeta(entry, device, sha256_hex(f"{device}:{seq}".encode()))
        self.metas.append(m)
        return m

    def seen(self, member, skip=""):
        h = {}
        for m in self.metas:
            if m.entry["by"] == member and m.device != skip:
                h[m.device] = [max(h.get(m.device, [0])[0], m.entry["seq"]), H]
        return h

    def remove(self, by, member, gen=0, seen=None):
        return self.add(
            by, {"op": "remove", "gen": gen, "member": member, "seen": self.seen(member) if seen is None else seen}
        )

    def rotate(self, by, parent=G, gen=0, cutoff=None, dev=""):
        meta = self.add(by, {"op": "rotate", "gen": gen, "cutoff": cutoff or {}}, parent, dev)
        return rotate_epoch_id(L, parent, meta.hash)

    def merge(self, by, heads, dev=""):
        return self.add(by, {"op": "merge", "parents": sorted(heads)}, merge_epoch_id(L, heads), dev)

    def state(self, metas=None):
        return compute_membership(L, "A", self.metas if metas is None else metas)


def reasons(s):
    return [f"{m.entry['by']}:{m.entry['op']}:{r}" for m, r in s.rejected]


def summary(s):
    return json.dumps(
        {
            "heads": s.heads,
            "current": s.current,
            "owners": s.owners,
            "members": sorted(s.members),
            "gone": sorted(s.gone),
            "nodes": sorted([n.id, sorted(n.excluded)] for n in s.nodes.values()),
            "rejected": reasons(s),
            "upgraded": s.upgraded,
            "invites": [f"{i['by']}:{invite_digest(L, i)}" for i in s.invites],
        }
    )


def family():
    w = World()
    for m in ("B", "C", "D"):
        w.add("A", {"op": "admit", "member": m})
    return w


def test_owner_removes_without_rotation():
    w = family()
    w.remove("A", "B")
    s = w.state()
    assert sorted(s.members) == ["A", "C", "D"] and s.gone == {"B"} and s.current == G and s.rejected == []
    w.add("C", {"op": "admit", "member": "B"})  # no re-admission
    assert sorted(w.state().members) == ["A", "C", "D"]


def test_non_owner_entries_are_ignored_and_reported():
    w = family()
    w.remove("B", "C")
    w.rotate("B")
    w.add("C", {"op": "transfer", "gen": 0, "member": "D", "seen": {}})
    w.remove("B", "A", 1)
    w.remove("A", "A")
    s = w.state()
    assert sorted(s.members) == ["A", "B", "C", "D"] and s.owner == "A" and s.heads == [G]
    assert reasons(s) == [
        f"A:remove:{NOT_OWNER}",
        f"B:remove:{NOT_OWNER}",
        f"B:rotate:{NOT_OWNER}",
        f"B:remove:{NOT_OWNER}",
        f"C:transfer:{NOT_OWNER}",
    ]


def test_entries_of_a_gone_member_and_leave():
    w = family()
    w.add("B", {"op": "admit", "member": "E"})
    w.remove("A", "B")
    w.add("B", {"op": "admit", "member": "P"})  # written afterwards: does not count
    s = w.state()
    assert sorted(s.members) == ["A", "C", "D", "E"] and "P" not in s.admitted
    w = family()
    w.add("B", {"op": "leave", "seen": {}})
    w.add("B", {"op": "admit", "member": "P"})
    w.add("A", {"op": "leave", "seen": {}})
    s = w.state()
    assert sorted(s.members) == ["A", "C", "D"] and reasons(s) == [f"A:leave:{OWNER_CANNOT_LEAVE}"]


def test_ownership_transfer():
    w = family()
    w.remove("A", "D")
    w.add("A", {"op": "transfer", "gen": 0, "member": "B", "seen": {}})
    w.remove("A", "C")  # after the transfer, same device
    w.rotate("A", dev="2")  # another device of the old owner, not in `seen`
    w.remove("A", "C", 1)  # pretending to be generation 1
    w.remove("B", "A", 1)  # the new owner removes the old one
    s = w.state()
    assert s.owners == ["A", "B"] and sorted(s.members) == ["B", "C"]
    assert reasons(s) == [f"A:remove:{NOT_OWNER}", f"A:remove:{NOT_OWNER}", f"A:rotate:{NOT_OWNER}"]
    w = family()
    w.remove("A", "D")
    w.add("A", {"op": "transfer", "gen": 0, "member": "D", "seen": {}})
    w.add("A", {"op": "transfer", "gen": 0, "member": "Z", "seen": {}})
    assert w.state().owner == "A"
    w = family()
    t1 = w.add("A", {"op": "transfer", "gen": 0, "member": "B", "seen": {}})
    t2 = w.add("A", {"op": "transfer", "gen": 0, "member": "C", "seen": {}}, dev="2")
    assert w.state().owner == ("B" if t1.hash < t2.hash else "C") and len(w.state().rejected) == 1


def test_rotation_and_concurrent_rotations_merge():
    w = family()
    w.remove("A", "D")
    e1 = w.rotate("A", cutoff={"D": {}})
    e2 = w.rotate("A", dev="2")  # the second device had not seen the removal
    s = w.state()
    assert s.heads == sorted([e1, e2]) and s.current is None
    assert s.nodes[e1].excluded == {"D"} and s.nodes[e2].excluded == set()
    for by, dev in (("A", ""), ("A", "2"), ("C", ""), ("D", "")):
        w.merge(by, [e1, e2], dev)
    s = w.state()
    m = merge_epoch_id(L, [e1, e2])
    assert s.heads == [m] and s.nodes[m].excluded == {"D"} and sorted(s.members) == ["A", "B", "C"]
    e3 = w.rotate("A", dev="3")
    s = w.state()
    assert s.heads == sorted([m, e3])
    w.merge("B", s.heads)
    assert len(w.state().heads) == 1


def test_v3_only_the_owner_upgrades_and_invites_stand_for_digests():
    w = family()
    w.add("B", {"op": "upgrade", "gen": 0})
    s = w.state()
    assert not s.upgraded and reasons(s) == ["B:upgrade:not signed by the owner"]
    w.add("A", {"op": "upgrade", "gen": 0})
    w.add("C", {"op": "invite", "provider": "p", "email": " Eve@X.org"})
    w.add("D", {"op": "invite", "provider": "p", "email_h": email_digest(L, "eve@x.org")})
    w.add("Z", {"op": "invite", "provider": "p", "email_h": email_digest(L, "z@x.org")})
    s = w.state()
    assert s.upgraded
    assert [invite_digest(L, i) for i in s.invites] == [email_digest(L, "eve@x.org")] * 2
    t = World()
    t.add("A", {"op": "admit", "member": "B"})
    t.add("A", {"op": "transfer", "gen": 0, "member": "B", "seen": {}})
    t.add("A", {"op": "upgrade", "gen": 0})
    assert not t.state().upgraded


step = st.tuples(
    st.integers(0, 4),
    st.integers(0, 4),
    st.sampled_from(["admit", "remove", "rotate", "transfer", "leave", "merge", "forged", "upgrade", "invite"]),
    st.integers(0, 9),
    st.sampled_from(["", "2"]),
    st.booleans(),
)


@settings(max_examples=300, deadline=None)
@given(st.lists(step, max_size=16), st.randoms(use_true_random=False))
def test_state_does_not_depend_on_reading_order(steps, rnd: random.Random):
    names = ["A", "B", "C", "D", "E"]
    w = World()
    for m in ("B", "C"):
        w.add("A", {"op": "admit", "member": m})
    for by_i, target_i, kind, at, dev, lag in steps:
        s = w.state()
        by = names[by_i] if kind in ("forged", "invite", "admit", "leave", "merge") else s.owner
        target = names[target_i]
        gen = at % 3 if kind == "forged" else len(s.owners) - 1
        ids = list(s.nodes)
        parent = ids[at % len(ids)]
        own = f"d_{by.lower()}{dev}"
        if kind == "admit":
            w.add(by, {"op": "admit", "member": target}, dev=dev)
        elif kind == "invite":
            mail = f"{target}@x"
            op = {"email": mail} if lag else {"email_h": email_digest(L, mail)}
            w.add(by, {"op": "invite", "provider": "p", **op}, dev=dev)
        elif kind == "upgrade":
            w.add(names[by_i] if lag else by, {"op": "upgrade", "gen": gen}, dev=dev)
        elif kind == "leave":
            w.add(by, {"op": "leave", "seen": {} if lag else w.seen(by, own)}, dev=dev)
        elif kind == "merge":
            if len(s.heads) > 1:
                w.merge(by, s.heads, dev)
        elif kind == "rotate":
            w.rotate(by, parent, gen, {} if lag else {target: {}}, dev)
        elif kind == "transfer":
            w.add(by, {"op": "transfer", "gen": gen, "member": target, "seen": {} if lag else w.seen(by, own)}, dev=dev)
        else:
            w.add(by, {"op": "remove", "gen": gen, "member": target, "seen": {} if lag else w.seen(target)}, dev=dev)
    ref = summary(w.state())
    shuffled = list(w.metas)
    rnd.shuffle(shuffled)
    assert summary(w.state(shuffled)) == ref
    assert summary(w.state(list(reversed(w.metas)))) == ref
    s = w.state()
    assert s.owner in s.members and not (s.gone & s.members)
