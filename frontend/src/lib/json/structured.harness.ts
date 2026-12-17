/** What `structured.ts`'s tests call. Imported by `structured.ts` as a type only. */
import * as Y from "yjs";

import { targetOf, type Action } from "./compile";
import type { Asked } from "./compile.harness";
import { project, around, walk, type Segment } from "./parse";
import { anchor, resolve } from "./shared";
import { Structured } from "./structured";

const textIn = (initial: string, client = 1) => {
  const doc = new Y.Doc();
  doc.clientID = client;
  const text = doc.getText("content");
  text.insert(0, initial);
  return { doc, text };
};

const aimed = (editor: Structured, path: Segment[], asked: Asked): Action => {
  const node = [...walk(editor.state.projection.root)].find(
    (one) => JSON.stringify(one.path) === JSON.stringify(path),
  )!;
  return { ...asked, target: targetOf(node) } as Action;
};

const FILE = '{\n  "name": "demo",\n  "count": 10,\n  "tags": ["a", "b"]\n}';

/**
 * Several actions, then as many undos: the text is back byte for byte, and
 * each undo took back exactly one action.
 */
export const undoesEach = () => {
  const { text } = textIn(FILE);
  const editor = new Structured(text, { dialect: "json" });
  const steps: [Segment[], Asked][] = [
    [["count"], { op: "set", value: 11 }],
    [[], { op: "add", key: "extra", value: { deep: [1] } }],
    [["tags"], { op: "insert", index: 1, value: "between" }],
    [["name"], { op: "rename", name: "title" }],
    [["tags", 0], { op: "remove" }],
  ];
  const texts = [text.toString()];
  for (const [path, asked] of steps) {
    editor.apply(aimed(editor, path, asked));
    texts.push(text.toString());
  }
  let eachStep = true;
  for (let n = steps.length - 1; n >= 0; n--) {
    editor.undo();
    if (text.toString() !== texts[n]) eachStep = false;
  }
  editor.redo();
  return { restored: text.toString() === texts[1] && texts[0] === FILE, eachStep, canUndo: editor.state.canUndo };
};

/** Undo takes back this editor's work and leaves what somebody typed alone. */
export const undoesOnlyItsOwn = () => {
  const { text } = textIn(FILE);
  const editor = new Structured(text, { dialect: "json" });
  editor.apply(aimed(editor, ["count"], { op: "set", value: 99 }));
  text.insert(text.toString().indexOf('"demo"') + 5, "!"); // somebody typing in Monaco
  editor.undo();
  return text.toString();
};

/** Every write this editor makes is announced, so that it gets stored; refusals are not. */
export const announces = () => {
  const { text } = textIn(FILE);
  let writes = 0;
  const editor = new Structured(text, { dialect: "json", wrote: () => writes++ });
  editor.apply(aimed(editor, ["count"], { op: "set", value: 1 }));
  editor.apply(aimed(editor, ["name"], { op: "rename", name: "count" })); // refused: taken
  editor.undo();
  text.insert(0, " "); // somebody else
  return writes;
};

export const readonlyRefuses = () => {
  const { text } = textIn(FILE);
  const editor = new Structured(text, { dialect: "json", readonly: true });
  const outcome = editor.apply(aimed(editor, ["count"], { op: "set", value: 1 }));
  return { outcome, text: text.toString() === FILE };
};

/**
 * When the text stops having a tree at all, the last one it had is still
 * there to show (read-only); when it has a broken one, that is shown instead.
 */
export const keepsTheLastGoodTree = () => {
  const { text } = textIn(FILE);
  const editor = new Structured(text, { dialect: "json" });
  text.delete(0, text.length);
  const emptied = { root: editor.state.projection.root !== undefined, lastGood: editor.state.lastGood?.root?.kind };
  text.insert(0, '{"half": ');
  const broken = { root: editor.state.projection.root?.kind, lastGoodIsNow: editor.state.lastGood?.text };
  return { emptied, broken };
};

const pair = (initial: string) => {
  const one = textIn(initial, 1);
  const two = { doc: new Y.Doc() };
  two.doc.clientID = 2;
  Y.applyUpdate(two.doc, Y.encodeStateAsUpdate(one.doc));
  const sync = () => {
    Y.applyUpdate(two.doc, Y.encodeStateAsUpdate(one.doc, Y.encodeStateVector(two.doc)));
    Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(two.doc, Y.encodeStateVector(one.doc)));
  };
  return {
    a: new Structured(one.text, { dialect: "json" }),
    b: new Structured(two.doc.getText("content"), { dialect: "json" }),
    sync,
  };
};

/**
 * `10 -> 20` and `10 -> 30` at once: valid JSON, wrong number, and both
 * editors say so, on the node it happened to, offering both values. Keeping
 * one on either side settles it everywhere.
 */
export const showsANumberConflict = () => {
  const { a, b, sync } = pair('{"n": 10, "m": 1}');
  a.apply(aimed(a, ["n"], { op: "set", value: 20 }));
  b.apply(aimed(b, ["n"], { op: "set", value: 30 }));
  sync();
  const describe = (editor: Structured) =>
    editor.state.conflicts.map((conflict) => ({
      on: conflict.node?.path,
      offered: conflict.runs.map((run) => run.text).sort(),
    }));
  const description = describe(a);
  const sameOnBoth = JSON.stringify(describe(b)) === JSON.stringify(description);
  const conflict = b.state.conflicts[0];
  b.resolve(conflict, conflict.runs.find((run) => run.text === "20")!);
  sync();
  return {
    shown: description,
    sameOnBoth,
    after: a.text.toString(),
    left: a.state.conflicts.length + b.state.conflicts.length,
  };
};

/** Two people adding different keys at once is a structural conflict nobody needs to hear about. */
export const quietWhenHarmless = () => {
  const { a, b, sync } = pair('{\n  "a": 1\n}');
  a.apply(aimed(a, [], { op: "add", key: "x", value: 1 }));
  b.apply(aimed(b, [], { op: "add", key: "y", value: 2 }));
  sync();
  return { shown: a.state.conflicts.length, problems: a.state.projection.problems.length };
};

/** A conflict settled by somebody else first cannot be settled again into a mess. */
export const settledOnce = () => {
  const { a, b, sync } = pair('{"n": 10}');
  a.apply(aimed(a, ["n"], { op: "set", value: 20 }));
  b.apply(aimed(b, ["n"], { op: "set", value: 30 }));
  sync();
  const fromA = a.state.conflicts[0];
  b.resolve(b.state.conflicts[0], b.state.conflicts[0].runs.find((run) => run.text === "30")!);
  sync();
  return { again: a.resolve(fromA, fromA.runs[0]), text: a.text.toString() };
};

/**
 * A focus held by anchor stays on the same value when somebody adds keys
 * above it and renames its parent -- where an offset or a path would not.
 */
export const focusFollows = () => {
  const { text } = textIn('{\n  "outer": {\n    "target": 5\n  }\n}');
  const before = project(text.toString());
  const target = [...walk(before.root)].find((node) => node.path.join(".") === "outer.target")!;
  const anchorPos = anchor(text, target.offset);
  text.insert(2, '"added": [1, 2, 3],\n  ');
  const key = text.toString().indexOf('"outer"');
  text.delete(key, '"outer"'.length);
  text.insert(key, '"renamed"');
  const now = resolve(text, anchorPos)!;
  return around(project(text.toString()), now)?.path;
};

/**
 * What a person is shown after two people each do one thing at once: the
 * kind of each conflict, and the versions it offers. The design's conflict
 * table, plus the two kinds no parser can see.
 */
export const shownAfter = (initial: string, a: [Segment[], Asked], b: [Segment[], Asked]) => {
  const { a: left, b: right, sync } = pair(initial);
  left.apply(aimed(left, ...a));
  right.apply(aimed(right, ...b));
  sync();
  return {
    text: left.text.toString(),
    shown: left.state.conflicts.map((conflict) => `${conflict.kind}: ${conflict.runs.map((run) => run.text).join(" | ")}`),
  };
};
