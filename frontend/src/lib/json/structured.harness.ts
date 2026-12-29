/** What `structured.ts`'s tests call. Imported by `structured.ts` as a type only. */
import * as Y from "yjs";

import { targetOf, type Action } from "./compile";
import type { UntargetedAction } from "./compile.harness";
import { project, around, walk, type Segment } from "./parse";
import { anchor, resolve } from "./shared";
import { StructuredEditor } from "./structured";

const textIn = (initial: string, client = 1) => {
  const doc = new Y.Doc();
  doc.clientID = client;
  const text = doc.getText("content");
  text.insert(0, initial);
  return { doc, text };
};

const aim = (editor: StructuredEditor, path: Segment[], action: UntargetedAction): Action => {
  const node = [...walk(editor.state.projection.root)].find(
    (one) => JSON.stringify(one.path) === JSON.stringify(path),
  )!;
  return { ...action, target: targetOf(node) } as Action;
};

const FILE = '{\n  "name": "demo",\n  "count": 10,\n  "tags": ["a", "b"]\n}';

/**
 * Several actions, then as many undos: the text is back byte for byte, and
 * each undo took back exactly one action.
 */
export const undoesEach = () => {
  const { text } = textIn(FILE);
  const editor = new StructuredEditor(text, { dialect: "json" });
  const steps: [Segment[], UntargetedAction][] = [
    [["count"], { op: "set", value: 11 }],
    [[], { op: "add", key: "extra", value: { deep: [1] } }],
    [["tags"], { op: "insert", index: 1, value: "between" }],
    [["name"], { op: "rename", name: "title" }],
    [["tags", 0], { op: "remove" }],
  ];
  const texts = [text.toString()];
  for (const [path, action] of steps) {
    editor.apply(aim(editor, path, action));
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
  const editor = new StructuredEditor(text, { dialect: "json" });
  editor.apply(aim(editor, ["count"], { op: "set", value: 99 }));
  text.insert(text.toString().indexOf('"demo"') + 5, "!"); // somebody typing in Monaco
  editor.undo();
  return text.toString();
};

/** One person's action, then what somebody else makes of the text, then the first one's undo: what it answers, and the text. */
export const undoAfter = (initial: string, path: Segment[], action: UntargetedAction, then: [find: string, removed: number, typed: string]) => {
  const [ada, ben] = [textIn(initial), textIn("", 2)];
  const editor = new StructuredEditor(ada.text, { dialect: "json" });
  editor.apply(aim(editor, path, action));
  Y.applyUpdate(ben.doc, Y.encodeStateAsUpdate(ada.doc));
  const [find, removed, typed] = then;
  const at = ben.text.toString().indexOf(find);
  ben.text.insert(at + removed, typed);
  ben.text.delete(at, removed);
  Y.applyUpdate(ada.doc, Y.encodeStateAsUpdate(ben.doc));
  const outcome = editor.undo();
  return { undone: outcome.ok || outcome.why, text: ada.text.toString() };
};

/** Every write this editor makes is announced, so that it gets stored; refusals are not. */
export const announces = () => {
  const { text } = textIn(FILE);
  let writes = 0;
  const editor = new StructuredEditor(text, { dialect: "json", onWrite: () => writes++ });
  editor.apply(aim(editor, ["count"], { op: "set", value: 1 }));
  editor.apply(aim(editor, ["name"], { op: "rename", name: "count" })); // refused: taken
  editor.undo();
  text.insert(0, " "); // somebody else
  return writes;
};

export const readonlyRefuses = () => {
  const { text } = textIn(FILE);
  const editor = new StructuredEditor(text, { dialect: "json", readonly: true });
  const outcome = editor.apply(aim(editor, ["count"], { op: "set", value: 1 }));
  return { outcome, text: text.toString() === FILE };
};

/**
 * When the text stops having a tree at all, the last one it had is still
 * there to show (read-only); when it has a broken one, that is shown instead.
 */
export const keepsTheLastGoodTree = () => {
  const { text } = textIn(FILE);
  const editor = new StructuredEditor(text, { dialect: "json" });
  text.delete(0, text.length);
  const afterEmptying = { root: editor.state.projection.root !== undefined, lastGood: editor.state.lastGood?.root?.kind };
  text.insert(0, '{"half": ');
  const afterBreaking = { root: editor.state.projection.root?.kind, lastGoodIsNow: editor.state.lastGood?.text };
  return { afterEmptying, afterBreaking };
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
    a: new StructuredEditor(one.text, { dialect: "json" }),
    b: new StructuredEditor(two.doc.getText("content"), { dialect: "json" }),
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
  a.apply(aim(a, ["n"], { op: "set", value: 20 }));
  b.apply(aim(b, ["n"], { op: "set", value: 30 }));
  sync();
  const describe = (editor: StructuredEditor) =>
    editor.state.conflicts.map((conflict) => ({
      on: conflict.node?.path,
      choices: conflict.runs.map((run) => run.text).sort(),
    }));
  const description = describe(a);
  const sameOnBoth = JSON.stringify(describe(b)) === JSON.stringify(description);
  const conflict = b.state.conflicts[0];
  b.resolve(conflict, conflict.runs.find((run) => run.text === "20")!);
  sync();
  return {
    conflicts: description,
    sameOnBoth,
    after: a.text.toString(),
    left: a.state.conflicts.length + b.state.conflicts.length,
  };
};

/** Two people adding different keys at once is a structural conflict nobody needs to hear about. */
export const quietWhenHarmless = () => {
  const { a, b, sync } = pair('{\n  "a": 1\n}');
  a.apply(aim(a, [], { op: "add", key: "x", value: 1 }));
  b.apply(aim(b, [], { op: "add", key: "y", value: 2 }));
  sync();
  return { conflicts: a.state.conflicts.length, problems: a.state.projection.problems.length };
};

/** A conflict settled by somebody else first cannot be settled again into a mess. */
export const resolveTwice = () => {
  const { a, b, sync } = pair('{"n": 10}');
  a.apply(aim(a, ["n"], { op: "set", value: 20 }));
  b.apply(aim(b, ["n"], { op: "set", value: 30 }));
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
export const actTogether = (initial: string, a: [Segment[], UntargetedAction], b: [Segment[], UntargetedAction]) => {
  const { a: left, b: right, sync } = pair(initial);
  left.apply(aim(left, ...a));
  right.apply(aim(right, ...b));
  sync();
  return {
    text: left.text.toString(),
    conflicts: left.state.conflicts.map((conflict) => `${conflict.kind}: ${conflict.runs.map((run) => run.text).join(" | ")}`),
  };
};
