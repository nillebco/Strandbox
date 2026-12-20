import random

import pycrdt
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from strandbox_tasks import doc as ops


def test_operations_api():
    d = ops.new_doc()
    out = {}
    u = ops.capture_update(
        d, lambda x: out.setdefault("id", ops.create_task(x, "Milk", labels=["groceries"], priority=2))
    )
    assert u is not None
    tid = out["id"]
    ops.capture_update(d, lambda x: ops.done(x, tid))
    ops.capture_update(d, lambda x: ops.set_field(x, tid, "notes", "organic"))
    ops.capture_update(d, lambda x: ops.delete(x, tid))
    t = ops.canonical_state(d)["tasks"][tid]
    assert t["done"] is True and t["deleted"] is True and t["notes"] == "organic" and t["priority"] == 2
    assert isinstance(t["priority"], int)
    assert ops.capture_update(d, lambda x: ops.done(x, tid)) is None
    assert ops.capture_update(d, lambda x: None) is None
    with pytest.raises(ValueError):
        ops.create_task(d, "x", priority=7)
    with pytest.raises(ValueError):
        ops.set_field(d, tid, "due", "not a date")


op_st = st.one_of(
    st.tuples(st.just("create"), st.integers(0, 2), st.text(max_size=8)),
    st.tuples(st.just("done"), st.integers(0, 2), st.integers(0, 20), st.booleans()),
    st.tuples(st.just("title"), st.integers(0, 2), st.integers(0, 20), st.text(max_size=8)),
    st.tuples(st.just("notes"), st.integers(0, 2), st.integers(0, 20), st.text(max_size=8)),
    st.tuples(st.just("delete"), st.integers(0, 2), st.integers(0, 20)),
    st.tuples(st.just("sync"), st.integers(0, 2), st.integers(0, 2)),
)


def run(ops_list):
    docs = [ops.new_doc() for _ in range(3)]
    updates, n = [], 0
    for op in ops_list:
        if op[0] == "sync":
            docs[op[2]].apply_update(docs[op[1]].get_update())
            continue
        d = docs[op[1]]
        ids = sorted(ops.tasks_map(d).keys())
        if op[0] == "create":
            n += 1
            tid = f"T{n:04d}"
            u = ops.capture_update(d, lambda x, t=tid, title=op[2]: ops.create_task(x, title, task_id=t))
        else:
            if not ids:
                continue
            target = ids[op[2] % len(ids)]
            fn = {
                "done": lambda x: ops.done(x, target, op[3]),
                "title": lambda x: ops.set_field(x, target, "title", op[3]),
                "notes": lambda x: ops.set_field(x, target, "notes", op[3]),
                "delete": lambda x: ops.delete(x, target),
            }[op[0]]
            u = ops.capture_update(d, fn)
        if u:
            updates.append(u)
    return updates


def apply_all(updates):
    d = pycrdt.Doc()
    ops.apply_all(d, updates)
    return ops.canonical_state_json(d)


def test_pycrdt_out_of_order_defect_is_worked_around():
    """Regression: pycrdt 0.14.13 loses "deleted" when u3 and u2 wait for u1 (found by Hypothesis)."""
    d = ops.new_doc()
    u1 = ops.capture_update(d, lambda x: ops.create_task(x, "", task_id="T1"))
    u2 = ops.capture_update(d, lambda x: ops.create_task(x, "", task_id="T2"))
    u3 = ops.capture_update(d, lambda x: ops.delete(x, "T1"))
    naive = pycrdt.Doc()
    for u in (u3, u2, u1):
        naive.apply_update(u)
    robust = pycrdt.Doc()
    ops.apply_all(robust, [u3, u2, u1])
    assert ops.canonical_state(robust)["tasks"]["T1"]["deleted"] is True
    # if this test fails here, the upstream defect is fixed: the workaround can be removed
    assert "deleted" not in ops.canonical_state(naive)["tasks"]["T1"]


@settings(max_examples=150, deadline=None)
@given(st.lists(op_st, max_size=40), st.randoms(use_true_random=False))
def test_convergence_any_order(ops_list, rnd: random.Random):
    updates = run(ops_list)
    ref = apply_all(updates)
    shuffled = list(updates)
    rnd.shuffle(shuffled)
    assert apply_all(shuffled) == ref
    assert apply_all(list(reversed(updates))) == ref
