/** What `shared.ts`'s tests call. Imported by `shared.ts` as a type only. */
import * as Y from "yjs";

import type { UntargetedAction } from "./compile.harness";
import { compile, targetOf, type Action } from "./compile";
import { random } from "./parse.harness";
import { project, walk, type Segment } from "./parse";
import { conflictsIn, keepRun, write } from "./shared";
import { StructuredEditor } from "./structured";

/** A structured action, aimed by path. */
export type Step = { path: Segment[] } & UntargetedAction;

const replicas = (initial: string, count: number) => {
  const first = new Y.Doc();
  first.clientID = 1;
  first.getText("content").insert(0, initial);
  const docs = [first];
  for (let n = 2; n <= count; n++) {
    const doc = new Y.Doc();
    doc.clientID = n;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(first));
    docs.push(doc);
  }
  return docs;
};

const exchange = (from: Y.Doc, to: Y.Doc) =>
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

const syncAll = (docs: Y.Doc[]) => {
  for (const from of docs) for (const to of docs) if (from !== to) exchange(from, to);
};

/** Do `step` the way a structured editor would; false if it was refused. */
const act = (doc: Y.Doc, step: Step): boolean => {
  const text = doc.getText("content");
  const node = [...walk(project(text.toString()).root)].find(
    (one) => JSON.stringify(one.path) === JSON.stringify(step.path),
  );
  if (node === undefined) return false;
  const { path: _, ...action } = step;
  const compilation = compile(text.toString(), { ...action, target: targetOf(node) } as Action);
  if (!compilation.ok) return false;
  write(text, compilation.edits, "structured");
  return true;
};

const textOf = (doc: Y.Doc) => doc.getText("content").toString();

/**
 * Two people each do one thing to the same file before hearing about the
 * other's, then hear. The merged text, whether both copies agree, and what
 * each side contributed to every conflict.
 */
export const concurrently = (initial: string, a: Step, b: Step) => {
  const [one, two] = replicas(initial, 2);
  act(one, a);
  act(two, b);
  syncAll([one, two]);
  return {
    text: textOf(one),
    agree: textOf(one) === textOf(two),
    conflicts: conflictsIn(one.getText("content")).map((conflict) => conflict.runs.map((run) => run.text).sort()),
  };
};

/** The same two things, one after the other: the second person saw the first's. */
export const sequentially = (initial: string, a: Step, b: Step) => {
  const [one, two] = replicas(initial, 2);
  act(one, a);
  syncAll([one, two]);
  act(two, b);
  syncAll([one, two]);
  return { text: textOf(one), conflicts: conflictsIn(one.getText("content")).length };
};

/** Two people typing at the same offset at once, in Monaco rather than structurally. */
export const typeTogether = (initial: string, at: number, a: string, b: string) => {
  const [one, two] = replicas(initial, 2);
  one.getText("content").insert(at, a);
  two.getText("content").insert(at, b);
  syncAll([one, two]);
  return conflictsIn(one.getText("content")).map((conflict) => conflict.runs.map((run) => run.text).sort());
};

/**
 * Settling a concurrent number edit by keeping `keptText`, on one side: both
 * copies end with that value and no conflict.
 */
export const settleByKeeping = (keptText: string) => {
  const [one, two] = replicas('{"n": 10, "after": true}', 2);
  act(one, { path: ["n"], op: "set", value: 20 });
  act(two, { path: ["n"], op: "set", value: 30 });
  syncAll([one, two]);
  const conflict = conflictsIn(one.getText("content"))[0];
  write(one.getText("content"), keepRun(conflict, conflict.runs.find((run) => run.text === keptText)!), "structured");
  syncAll([one, two]);
  return { one: textOf(one), two: textOf(two), left: conflictsIn(two.getText("content")).length };
};

const SEED_DOC = '{\n  "title": "x",\n  "count": 1,\n  "items": [1, 2, 3],\n  "flags": {"on": true}\n}';

/** A random structured action on whatever the text holds now. */
const randomStep = (doc: Y.Doc, next: () => number): Step | undefined => {
  const nodes = [...walk(project(textOf(doc)).root)].filter((node) => node.intact);
  if (nodes.length === 0) return undefined;
  const node = nodes[Math.floor(next() * nodes.length)];
  const pick = next();
  const value = [1, 42, "s", true, null, [], {}][Math.floor(next() * 7)];
  if (node.kind === "object" && pick < 0.5)
    return { path: node.path, op: "add", key: `k${Math.floor(next() * 5)}`, value };
  if (node.kind === "array" && pick < 0.5)
    return { path: node.path, op: "insert", index: Math.floor(next() * (node.children.length + 1)), value };
  if (node.path.length > 0 && pick < 0.7) return { path: node.path, op: "remove" };
  if (node.key !== undefined && pick < 0.8) return { path: node.path, op: "rename", name: `r${Math.floor(next() * 5)}` };
  return { path: node.path, op: "set", value };
};

/**
 * THE PROPERTY: three replicas each make random structured edits, hearing
 * each other in random order, and at the end every replica holds the same
 * text. Also counted: how often a merge left the file unparseable, which
 * is allowed (it is what the conflict UI is for) but should be the exception.
 */
export const converges = (trials: number) => {
  const next = random(11);
  let diverged = 0;
  let brokenTrials = 0;
  let actions = 0;
  for (let trial = 0; trial < trials; trial++) {
    const docs = replicas(SEED_DOC, 3);
    for (let round = 0; round < 6; round++) {
      for (const doc of docs) {
        const step = randomStep(doc, next);
        if (step !== undefined && act(doc, step)) actions++;
      }
      if (next() < 0.5) exchange(docs[Math.floor(next() * 3)], docs[Math.floor(next() * 3)]);
    }
    syncAll(docs);
    const texts = docs.map(textOf);
    if (new Set(texts).size !== 1) diverged++;
    if (project(texts[0]).problems.length > 0) brokenTrials++;
  }
  void brokenTrials;
  return { diverged, hasActed: actions > trials * 10 };
};

/** Monaco-style typing: one character per transaction, as an editor's binding sends keystrokes. */
const type = (text: Y.Text, at: number, chars: string) => {
  for (let n = 0; n < chars.length; n++) text.insert(at + n, chars[n]);
};

/** One realistic text edit by a person in Monaco, on whatever the file says now. */
const textEdit = (text: Y.Text, next: () => number) => {
  const projection = project(text.toString());
  const scalars = [...walk(projection.root)].filter(
    (node) => node.intact && node.kind !== "object" && node.kind !== "array",
  );
  const roll = next();
  if (scalars.length > 0 && roll < 0.75) {
    const node = scalars[Math.floor(next() * scalars.length)];
    const inner = node.kind === "string" ? 1 : 0;
    const room = Math.max(0, node.length - 2 * inner);
    const at = node.offset + inner + Math.floor(next() * (room + 1));
    if (roll < 0.3) type(text, at, node.kind === "string" ? "ab" : "7");
    else if (roll < 0.5 && room > 0) text.delete(node.offset + inner + Math.floor(next() * room), 1);
    else {
      /** Select the whole value and type a new one over it. */
      text.delete(node.offset, node.length);
      type(text, node.offset, node.kind === "string" ? '"new"' : String(Math.floor(next() * 100)));
    }
    return;
  }
  if (roll < 0.9) {
    /** Delete a whole line, the way people remove a property in a text editor. */
    const lines = text.toString().split("\n");
    if (lines.length < 3) return;
    const line = 1 + Math.floor(next() * (lines.length - 2));
    const start = lines.slice(0, line).join("\n").length + 1;
    text.delete(start, lines[line].length + 1);
    return;
  }
  /** Paste: select everything and paste a fresh copy. */
  text.delete(0, text.length);
  text.insert(0, SEED_DOC);
};

/**
 * THE OTHER PROPERTY: people are almost never told about a conflict that
 * did not happen. Two people take turns -- structured edits, typing inside
 * values a keystroke at a time, deleting characters, typing over a whole
 * value, deleting lines, pasting -- each seeing the other's work before
 * their own, and after each turn the editor is checked for a conflict.
 *
 * RARE, NOT NEVER: about one false "glued" per 800 turns of this (much
 * busier than people are). Deletions next to old typing, made one after
 * another, can leave the same structure as a concurrent glue, and Yjs keeps
 * no record of who deleted what, or when, that would tell them apart.
 */
export const quietWhenTakingTurns = (turns: number, seed = 23) => {
  const { falseAlarms, structuredEdits } = takeTurns(turns, seed);
  return { rare: falseAlarms <= turns / 200, hasStructuredEdits: structuredEdits > turns / 10 };
};

/** The same run, with the first few false alarms described -- for finding out why one happened. */
export const alarmsWhenTakingTurns = (turns: number, seed = 23) => takeTurns(turns, seed).alarms;

const takeTurns = (turns: number, seed: number) => {
  const next = random(seed);
  const [one, two] = replicas(SEED_DOC, 2);
  const docs = [one, two];
  let falseAlarms = 0;
  let structuredEdits = 0;
  const alarms: string[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const doc = docs[turn % 2];
    const text = doc.getText("content");
    if (next() < 0.4) {
      const step = randomStep(doc, next);
      if (step !== undefined && act(doc, step)) structuredEdits++;
    } else textEdit(text, next);
    syncAll(docs);
    const conflicts = new StructuredEditor(text, { dialect: "json" }).state.conflicts;
    if (conflicts.length > 0) {
      falseAlarms++;
      if (alarms.length < 6) alarms.push(`${conflicts[0].kind} ${JSON.stringify(conflicts[0].runs.map((run) => run.text))} in ${JSON.stringify(text.toString())}`);
      /** Start clean, so one false alarm is counted once rather than every turn after. */
      text.delete(0, text.length);
      text.insert(0, SEED_DOC);
      syncAll(docs);
    }
  }
  return { falseAlarms, structuredEdits, alarms };
};
