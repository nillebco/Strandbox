import { captureUpdate } from "@strandbox/core";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { canonicalState, canonicalStateJson, createTask, deleteTask, listTasks, setDone, setTaskField, tasksMap } from "../src/index.js";

describe("Yjs model and operations API", () => {
  it("create/set/done/delete and empty transaction", () => {
    const d = new Y.Doc();
    let id = "";
    const u = captureUpdate(d, (doc) => {
      id = createTask(doc, { title: "Milk", labels: ["groceries"], priority: 2, notes: "organic" });
    });
    expect(u).not.toBeNull();
    captureUpdate(d, (doc) => setDone(doc, id));
    captureUpdate(d, (doc) => setTaskField(doc, id, "notes", "semi-skimmed"));
    captureUpdate(d, (doc) => deleteTask(doc, id));
    const t = canonicalState(d).tasks[id];
    expect(t).toMatchObject({ title: "Milk", done: true, deleted: true, notes: "semi-skimmed", labels: ["groceries"], priority: 2 });
    expect(tasksMap(d).has(id)).toBe(true);
    expect(captureUpdate(d, (doc) => setDone(doc, id))).toBeNull();
    expect(captureUpdate(d, () => {})).toBeNull();
  });
  it("sorted materialized view, without deleted tasks", () => {
    const d = new Y.Doc();
    createTask(d, { title: "b", order: "2" }, "T1");
    createTask(d, { title: "a", order: "1" }, "T2");
    createTask(d, { title: "c", order: "3" }, "T3");
    deleteTask(d, "T3");
    expect(listTasks(d).map((t) => t.title)).toEqual(["a", "b"]);
    expect(listTasks(d, { includeDeleted: true })).toHaveLength(3);
  });
  it("invalid values refused", () => {
    const d = new Y.Doc();
    expect(() => captureUpdate(d, (doc) => createTask(doc, { title: "x", priority: 7 }))).toThrow();
    const id = createTask(d, { title: "x" });
    expect(() => setTaskField(d, id, "due", "not a date")).toThrow();
    expect(() => setTaskField(d, "unknown", "done", true)).toThrow();
  });
});

type Op =
  | { k: "create"; who: number; title: string }
  | { k: "done"; who: number; target: number; v: boolean }
  | { k: "title"; who: number; target: number; title: string }
  | { k: "notes"; who: number; target: number; text: string }
  | { k: "delete"; who: number; target: number }
  | { k: "sync"; from: number; to: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ k: fc.constant("create" as const), who: fc.nat(2), title: fc.string({ maxLength: 8 }) }),
  fc.record({ k: fc.constant("done" as const), who: fc.nat(2), target: fc.nat(20), v: fc.boolean() }),
  fc.record({ k: fc.constant("title" as const), who: fc.nat(2), target: fc.nat(20), title: fc.string({ maxLength: 8 }) }),
  fc.record({ k: fc.constant("notes" as const), who: fc.nat(2), target: fc.nat(20), text: fc.string({ maxLength: 8 }) }),
  fc.record({ k: fc.constant("delete" as const), who: fc.nat(2), target: fc.nat(20) }),
  fc.record({ k: fc.constant("sync" as const), from: fc.nat(2), to: fc.nat(2) }),
);

/** Runs the operations on 3 clients and returns every update produced (one per transaction). */
function run(ops: Op[]): Uint8Array[] {
  const docs = [0, 1, 2].map(() => new Y.Doc());
  const updates: Uint8Array[] = [];
  let n = 0;
  for (const op of ops) {
    if (op.k === "sync") {
      Y.applyUpdate(docs[op.to] as Y.Doc, Y.encodeStateAsUpdate(docs[op.from] as Y.Doc));
      continue;
    }
    const d = docs[op.who] as Y.Doc;
    const ids = [...tasksMap(d).keys()].sort();
    const target = op.k === "create" ? undefined : ids[op.target % Math.max(ids.length, 1)];
    if (op.k !== "create" && !target) continue;
    const u = captureUpdate(d, (doc) => {
      if (op.k === "create") createTask(doc, { title: op.title }, `T${String(++n).padStart(4, "0")}`);
      else if (op.k === "done") setDone(doc, target as string, op.v);
      else if (op.k === "title") setTaskField(doc, target as string, "title", op.title);
      else if (op.k === "notes") setTaskField(doc, target as string, "notes", op.text);
      else if (op.k === "delete") deleteTask(doc, target as string);
    });
    if (u) updates.push(u);
  }
  return updates;
}

describe("convergence (fast-check)", () => {
  it("same final state whatever the order updates are applied in", async () => {
    await fc.assert(
      fc.property(fc.array(opArb, { maxLength: 40 }), fc.integer(), fc.integer(), (ops, s1, s2) => {
        const updates = run(ops);
        const apply = (order: Uint8Array[]) => {
          const d = new Y.Doc();
          for (const u of order) Y.applyUpdate(d, u);
          return canonicalStateJson(d);
        };
        const shuffle = (seed: number) => {
          const a = [...updates];
          let x = seed >>> 0 || 1;
          for (let i = a.length - 1; i > 0; i--) {
            x = (x * 1103515245 + 12345) >>> 0;
            const j = x % (i + 1);
            [a[i], a[j]] = [a[j] as Uint8Array, a[i] as Uint8Array];
          }
          return a;
        };
        const ref = apply(updates);
        expect(apply(shuffle(s1))).toBe(ref);
        expect(apply(shuffle(s2))).toBe(ref);
        expect(apply([...updates].reverse())).toBe(ref);
      }),
      { numRuns: 150 },
    );
  });
});

describe("out-of-order delivery (regression for the defect observed on the pycrdt side)", () => {
  it("Yjs keeps deleted=true when u3 and u2 arrive before u1", () => {
    const d = new Y.Doc();
    const u1 = captureUpdate(d, (x) => createTask(x, { title: "" }, "T1")) as Uint8Array;
    const u2 = captureUpdate(d, (x) => createTask(x, { title: "" }, "T2")) as Uint8Array;
    const u3 = captureUpdate(d, (x) => deleteTask(x, "T1")) as Uint8Array;
    const r = new Y.Doc();
    for (const u of [u3, u2, u1]) Y.applyUpdate(r, u);
    expect(canonicalState(r).tasks.T1?.deleted).toBe(true);
  });
});
