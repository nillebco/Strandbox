/**
 * Strandbox "tasks" domain: Y.Doc schema, operations (create / set / done / delete) and materialized view.
 * No crypto and no sync here: everything goes through the kernel (@strandbox/core).
 */
import { type AppSpec, docState, docStateJson } from "@strandbox/core";
import { ulid } from "@strandbox/crypto";
import * as Y from "yjs";

export const TASKS_APP: AppSpec = { id: "tasks", schema: 1, roots: { tasks: "map" } };

export interface TaskInit {
  title: string;
  notes?: string;
  done?: boolean;
  due?: string | null;
  priority?: number;
  order?: string;
  parent?: string | null;
  labels?: string[];
}
export type ScalarField = "title" | "done" | "due" | "priority" | "order" | "parent" | "deleted";
export type TaskField = ScalarField | "notes" | "labels";

export interface Task {
  id: string;
  title: string;
  notes: string;
  done: boolean;
  due: string | null;
  priority: number;
  order: string;
  parent: string | null;
  labels: string[];
  deleted: boolean;
}

export const tasksMap = (doc: Y.Doc): Y.Map<Y.Map<unknown>> => doc.getMap("tasks");

function checkValue(field: TaskField, value: unknown): void {
  const ok = {
    title: () => typeof value === "string",
    notes: () => typeof value === "string",
    done: () => typeof value === "boolean",
    deleted: () => typeof value === "boolean",
    due: () => value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value))),
    priority: () => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 3,
    order: () => typeof value === "string",
    parent: () => value === null || typeof value === "string",
    labels: () => Array.isArray(value) && value.every((x) => typeof x === "string"),
  }[field];
  if (!ok?.()) throw new Error(`invalid value for ${field}`);
}

export function createTask(doc: Y.Doc, init: TaskInit, id: string = ulid()): string {
  const t = new Y.Map<unknown>();
  const v = {
    title: init.title,
    done: init.done ?? false,
    due: init.due ?? null,
    priority: init.priority ?? 0,
    order: init.order ?? id,
    parent: init.parent ?? null,
    deleted: false,
  };
  for (const [k, x] of Object.entries(v)) checkValue(k as TaskField, x);
  doc.transact(() => {
    tasksMap(doc).set(id, t);
    for (const [k, x] of Object.entries(v)) t.set(k, x);
    const notes = new Y.Text();
    t.set("notes", notes);
    if (init.notes) notes.insert(0, init.notes);
    const labels = new Y.Array<string>();
    t.set("labels", labels);
    if (init.labels?.length) labels.push(init.labels);
  });
  return id;
}

function task(doc: Y.Doc, id: string): Y.Map<unknown> {
  const t = tasksMap(doc).get(id);
  if (!t) throw new Error(`unknown task: ${id}`);
  return t;
}

export function setTaskField(doc: Y.Doc, id: string, field: TaskField, value: unknown): void {
  checkValue(field, value);
  const t = task(doc, id);
  doc.transact(() => {
    if (field === "notes") {
      const txt = t.get("notes") as Y.Text;
      if (txt.toString() === value) return;
      txt.delete(0, txt.length);
      txt.insert(0, value as string);
    } else if (field === "labels") {
      const arr = t.get("labels") as Y.Array<string>;
      if (JSON.stringify(arr.toArray()) === JSON.stringify(value)) return;
      arr.delete(0, arr.length);
      arr.push(value as string[]);
    } else if (t.get(field) !== value) {
      t.set(field, value);
    }
  });
}
export const setDone = (doc: Y.Doc, id: string, done = true): void => setTaskField(doc, id, "done", done);
/** Soft delete: the Y.Map is never removed. */
export const deleteTask = (doc: Y.Doc, id: string): void => setTaskField(doc, id, "deleted", true);

export interface TasksState {
  settings: Record<string, unknown>;
  tasks: Record<string, Record<string, unknown>>;
}
/** Canonical JSON view of the state (compared between TS and Python, serialized with JCS). */
export const canonicalState = (doc: Y.Doc): TasksState => docState(doc, TASKS_APP) as unknown as TasksState;
export const canonicalStateJson = (doc: Y.Doc): string => docStateJson(doc, TASKS_APP);

/** Materialized view: tasks sorted by `order` (then id), deleted ones excluded unless requested. */
export function listTasks(doc: Y.Doc, opts: { includeDeleted?: boolean } = {}): Task[] {
  return Object.entries(canonicalState(doc).tasks)
    .map(([id, t]) => ({ id, ...t }) as Task)
    .filter((t) => opts.includeDeleted || !t.deleted)
    .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1));
}
