/** What `settle.ts`'s tests call. Imported by `settle.ts` as a type only. */
import * as Y from "yjs";

import type { UntargetedAction } from "./compile.harness";
import { compile, targetOf, type Action } from "./compile";
import { random } from "./parse.harness";
import { editInTurn } from "./people.harness";
import { project, walk, type Json, type Node, type Segment } from "./parse";
import { documentJudge, PLAIN, Settler, type Policy } from "./settle";
import { conflictsIn, forksIn, straysIn, write } from "./shared";

/**
 * One thing a person does: a structured action aimed by path, or typing in
 * Monaco -- characters typed into a string at an index of its contents,
 * characters erased there, or a whole value selected and typed over.
 */
export type Op =
  | ({ path: Segment[] } & UntargetedAction)
  | { path: Segment[]; typedText: string; at: number }
  | { path: Segment[]; erase: number; at: number }
  | { path: Segment[]; over: string };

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
  for (const from of docs)
    for (const to of docs) if (from !== to) exchange(from, to);
};
const textOf = (doc: Y.Doc) => doc.getText("content").toString();

const nodeAt = (doc: Y.Doc, path: Segment[]): Node | undefined =>
  [...walk(project(textOf(doc)).root)].find(
    (one) => JSON.stringify(one.path) === JSON.stringify(path),
  );

/** Do `op` the way a person would; false if it could not be done. */
export const perform = (doc: Y.Doc, op: Op): boolean => {
  const text = doc.getText("content");
  const node = nodeAt(doc, op.path);
  if (node === undefined) return false;
  if ("typedText" in op) {
    if (node.kind !== "string") return false;
    // One character per transaction, as an editor's binding sends keystrokes.
    let at = node.offset + 1 + Math.min(op.at, node.length - 2);
    // Not inside an escape: a person typing there breaks the file on their own.
    if (textOf(doc)[at - 1] === "\\" && at < node.offset + node.length - 1)
      at++;
    for (let n = 0; n < op.typedText.length; n++) text.insert(at + n, op.typedText[n]);
    return true;
  }
  if ("erase" in op) {
    if (node.kind !== "string") return false;
    const room = node.length - 2;
    const at = Math.min(op.at, room);
    const count = Math.min(op.erase, room - at);
    if (count <= 0) return false;
    // A person erasing half an escape breaks the file on their own; not what this is about.
    if (
      textOf(doc)
        .slice(
          node.offset + 1 + Math.max(0, at - 1),
          node.offset + 2 + at + count,
        )
        .includes("\\")
    )
      return false;
    for (let n = 0; n < count; n++)
      text.delete(node.offset + 1 + at + count - 1 - n, 1);
    return true;
  }
  if ("over" in op) {
    if (node.kind === "object" || node.kind === "array") return false;
    text.delete(node.offset, node.length);
    for (let n = 0; n < op.over.length; n++)
      text.insert(node.offset + n, op.over[n]);
    return true;
  }
  const { path: _, ...action } = op;
  const compilation = compile(textOf(doc), {
    ...action,
    target: targetOf(node),
  } as Action);
  if (!compilation.ok) return false;
  write(text, compilation.edits, "structured");
  return true;
};

/** Each replica's settler, from when the replica was made: what it hears, and in what order, decides what it settles. */
const settlers = new WeakMap<Y.Doc, Settler>();
const watch = (docs: Y.Doc[], policy: Policy) => {
  for (const doc of docs)
    settlers.set(doc, new Settler(doc.getText("content"), { judge: (now) => documentJudge(project(now), policy), schedule: () => {} }));
  return docs;
};

/** Settle one replica as its client would on its next frame. True if it wrote. */
const settleOne = (doc: Y.Doc) => settlers.get(doc)!.flush();

/** Every replica settles, hearing each other, until nobody has anything left to settle. */
const settleAll = (docs: Y.Doc[]) => {
  for (let round = 0; round < 8; round++) {
    syncAll(docs);
    let hasWritten = false;
    for (const doc of docs) hasWritten = settleOne(doc) || hasWritten;
    if (!hasWritten) return round;
  }
  syncAll(docs);
  return 8;
};

const clean = (text: string) => {
  const projection = project(text);
  return (
    projection.root !== undefined &&
    projection.problems.length === 0 &&
    ![...walk(projection.root)].some((node) => node.duplicate !== undefined)
  );
};

/**
 * Each person does their thing before hearing anybody else's; then they all
 * hear, and every client settles. What everybody ends with.
 */
export const together = (initial: string, ops: Op[], lines?: string) => {
  const policy: Policy =
    lines === undefined
      ? PLAIN
      : { text: (path, kind) => kind === "string" || path.at(-1) === lines };
  const docs = watch(replicas(initial, ops.length), policy);
  ops.forEach((op, n) => perform(docs[n], op));
  settleAll(docs);
  const texts = docs.map(textOf);
  return {
    text: texts[0],
    agree: new Set(texts).size === 1,
    clean: clean(texts[0]),
  };
};

const SEED = JSON.stringify(
  {
    title: "notes on a thing",
    count: 12,
    on: true,
    tags: ["alpha", "beta"],
    owner: { name: "sam", age: 30 },
    lines: ["one\n", "two\n"],
  },
  null,
  2,
);

/** A random thing a person might do to whatever the file says now. */
const randomOp = (doc: Y.Doc, next: () => number): Op | undefined => {
  const nodes = [...walk(project(textOf(doc)).root)].filter(
    (node) => node.intact,
  );
  if (nodes.length === 0) return undefined;
  const node = nodes[Math.floor(next() * nodes.length)];
  const roll = next();
  const value = ([7, 42, "word", true, null, [], {}, { a: 1 }] as Json[])[
    Math.floor(next() * 8)
  ];
  if (node.kind === "string" && roll < 0.45)
    return {
      path: node.path,
      typedText: ["x", "yz", " and more", "é"][Math.floor(next() * 4)],
      at: Math.floor(next() * node.length),
    };
  if (node.kind === "string" && roll < 0.6)
    return {
      path: node.path,
      erase: 1 + Math.floor(next() * 3),
      at: Math.floor(next() * node.length),
    };
  if ((node.kind === "number" || node.kind === "boolean") && roll < 0.4)
    return { path: node.path, over: String(Math.floor(next() * 1000)) };
  if (node.kind === "object" && roll < 0.55)
    return {
      path: node.path,
      op: "add",
      key: `k${Math.floor(next() * 4)}`,
      value,
    };
  if (node.kind === "array" && roll < 0.55)
    return {
      path: node.path,
      op: "insert",
      index: Math.floor(next() * (node.children.length + 1)),
      value,
    };
  if (node.path.length > 0 && roll < 0.7)
    return { path: node.path, op: "remove" };
  if (node.key !== undefined && roll < 0.78)
    return {
      path: node.path,
      op: "rename",
      name: `r${Math.floor(next() * 3)}`,
    };
  if (node.path.length > 0) return { path: node.path, op: "set", value };
  return undefined;
};

/**
 * THE PROPERTY, for a plain JSON file: two to five people, each doing
 * anything -- structured edits, typing into strings, erasing, typing over
 * values -- hearing each other at random, every client settling as it
 * hears. At the end, everybody holds the same text, and it parses with no
 * duplicate keys. The seeds that did not are returned, with their text.
 */
export const soak = (
  seeds: number,
  rounds: number,
  hear = 0.5,
  log?: (line: string) => void,
  only?: number,
  crowd?: number,
  settles = true,
) => {
  const bad: string[] = [];
  let hasReported = false;
  for (let seed = 1; seed <= seeds; seed++) {
    if (only !== undefined && seed !== only) continue;
    const next = random(seed * 7919);
    const people = crowd ?? 2 + (seed % 4);
    const docs = watch(replicas(SEED, people), PLAIN);
    for (let round = 0; round < rounds; round++) {
      for (const doc of docs) {
        if (next() < 0.3) continue;
        const op = randomOp(doc, next);
        if (op !== undefined && perform(doc, op)) {
          log?.(
            `${doc.clientID} ${JSON.stringify(op)} -> ${JSON.stringify(textOf(doc))}${clean(textOf(doc)) ? "" : "  BROKEN"}`,
          );
        }
      }
      // Some of them hear some of the others, and settle what they heard.
      for (const from of docs)
        for (const to of docs) {
          if (from === to || next() >= hear) continue;
          {
            const before = [textOf(from), textOf(to)];
            const wasClean = clean(before[0]) && clean(before[1]);
            exchange(from, to);
            const mergedText = textOf(to);
            const hasSettled = settles && settleOne(to);
            if (
              log &&
              wasClean &&
              !clean(textOf(to)) &&
              !hasReported &&
              only !== undefined
            ) {
              log(
                `FIRST BREAK ${from.clientID}->${to.clientID}\nfrom: ${JSON.stringify(before[0])}\nto:   ${JSON.stringify(before[1])}\nmerged: ${JSON.stringify(mergedText)}\nsettled: ${JSON.stringify(textOf(to))}`,
              );
              hasReported = true;
              const text = to.getText("content");
              const judge = documentJudge(project(text.toString()), PLAIN);
              log(
                `conflicts: ${JSON.stringify(conflictsIn(text).map((c) => [c.runs.map((r) => [r.client, r.text]), judge.matters(c)]))}`,
              );
              log(
                `forks: ${JSON.stringify(forksIn(text).map((c) => [c.runs.map((r) => [r.client, r.text]), judge.matters(c)]))}`,
              );
              log(
                `strays: ${JSON.stringify(straysIn(text).map((c, _, all) => [c.runs[0].text, judge.shouldDrop(c, all)]))}`,
              );
              log(
                `problems: ${JSON.stringify(project(text.toString()).problems)}`,
              );
            }

            log?.(
              `${from.clientID}->${to.clientID}${hasSettled ? " settled" : ""}: ${JSON.stringify(textOf(to))}${clean(textOf(to)) ? "" : "  BROKEN"}`,
            );
          }
        }
    }
    if (settles) settleAll(docs);
    else syncAll(docs);
    const texts = docs.map(textOf);
    if (new Set(texts).size !== 1) bad.push(`seed ${seed}: diverged`);
    else if (!clean(texts[0]))
      bad.push(`seed ${seed}: ${JSON.stringify(texts[0])}`);
  }
  return bad;
};

/** How many of `seeds` soaks end clean, for measuring rather than asserting. */
export const soakRate = (seeds: number, rounds: number, hear?: number) => {
  const bad = soak(seeds, rounds, hear);
  return { seeds, bad: bad.length, first: bad.slice(0, 5) };
};

const PAIR_DOC = JSON.stringify(
  {
    title: "notes",
    count: 12,
    tags: ["alpha", "beta", "gamma"],
    owner: { name: "sam", age: 30 },
    on: true,
  },
  null,
  2,
);

/** Things one person can do to `PAIR_DOC`, covering every kind of value and every end of every list. */
const PAIR_OPS: Op[] = [
  { path: ["title"], typedText: "x", at: 2 },
  { path: ["title"], typedText: "yz", at: 5 },
  { path: ["title"], erase: 2, at: 1 },
  { path: ["title"], op: "set", value: "other" },
  { path: ["title"], over: '"typed over"' },
  { path: ["count"], op: "set", value: 99 },
  { path: ["count"], over: "345" },
  { path: ["count"], op: "remove" },
  { path: ["title"], op: "remove" },
  { path: ["on"], op: "remove" },
  { path: ["title"], op: "rename", name: "name" },
  { path: [], op: "add", key: "extra", value: 1 },
  { path: [], op: "add", key: "extra", value: [2] },
  { path: ["tags"], op: "insert", index: 0, value: "first" },
  { path: ["tags"], op: "insert", index: 3, value: "last" },
  { path: ["tags"], op: "insert", index: 1, value: { k: 1 } },
  { path: ["tags", 0], op: "remove" },
  { path: ["tags", 1], op: "remove" },
  { path: ["tags", 2], op: "remove" },
  { path: ["tags", 1], typedText: "Q", at: 2 },
  { path: ["tags", 1], op: "set", value: 5 },
  { path: ["tags"], op: "remove" },
  { path: ["owner"], op: "remove" },
  { path: ["owner"], op: "add", key: "role", value: "admin" },
  { path: ["owner", "name"], typedText: "my", at: 3 },
  { path: ["owner", "age"], op: "set", value: 31 },
  { path: ["owner"], op: "set", value: null },
];

/** Every ordered pair of `PAIR_OPS` done at once by two people: the ones that did not end clean and agreed. */
export const everyPair = () => {
  const bad: string[] = [];
  let tried = 0;
  for (const a of PAIR_OPS)
    for (const b of PAIR_OPS) {
      tried++;
      const result = together(PAIR_DOC, [a, b]);
      if (!result.agree || !result.clean) bad.push(result.text);
    }
  /** The one case left: a comma before a closing bracket, with nothing between. */
  const onlyCommas = bad.every((text) => /,\s*[}\]]/.test(text));
  return { tried, bad: bad.length, onlyCommas };
};

/**
 * How a soak of `seeds` sessions ends: how many diverged (never allowed),
 * and whether no more than `most` ended with a problem in the text -- which
 * a person sees in the tree, and is what is left after settling.
 */
export const holdsUp = (
  people: number,
  seeds: number,
  rounds: number,
  hear: number,
  most: number,
) => {
  const bad = soak(seeds, rounds, hear, undefined, undefined, people, true);
  return {
    diverged: bad.filter((one) => one.endsWith("diverged")).length,
    fewBroken: bad.length <= most,
  };
};

/** The same, with nobody settling: what the rules are worth. */
export const soakWithoutSettling = (
  people: number,
  seeds: number,
  rounds: number,
  hear: number,
) => soak(seeds, rounds, hear, undefined, undefined, people, false).length;

/**
 * A number replaced by three people, each knowing a different amount: the
 * second replaces the first's value, the third replaces the second's having
 * heard it, and the fourth replaces the first's having heard neither. The
 * third's and fourth's land side by side with nothing deleted between them
 * -- `-2-1`, which the parse reads as `-2` and junk. What everybody ends with.
 */
export const retypeUnseen = (values: [string, string, string, string]) => {
  const docs = [1, 2, 4, 5].map((id) => {
    const doc = new Y.Doc();
    doc.clientID = id;
    return doc;
  });
  docs[0].getText("content").insert(0, `{"x": ${values[0]}, "y": 1}`);
  for (const doc of docs.slice(1)) exchange(docs[0], doc);
  watch(docs, PLAIN);
  const over = (doc: Y.Doc, value: string) =>
    perform(doc, { path: ["x"], over: value });
  over(docs[1], values[1]);
  exchange(docs[1], docs[2]);
  over(docs[2], values[2]);
  over(docs[3], values[3]);
  settleAll(docs);
  const texts = docs.map(textOf);
  return { text: texts[0], agree: new Set(texts).size === 1 };
};

const BY_LINES = `${JSON.stringify({ name: "Ada", age: 36, likes: ["math", "music"], town: "London", born: 1815 }, null, 2)}\n`;

/** People editing a plain JSON file by hand in turn, and what settling took out (`editInTurn`). */
export const inTurn = (people: number, sessions: number) =>
  editInTurn(people, sessions, BY_LINES, (text) => new Settler(text, { judge: (now) => documentJudge(project(now)), schedule: () => {} }));

/**
 * One person replaces a line as people do: types the new one above it, deletes
 * the old one, and takes the indentation back. Everybody has heard of every key
 * before the next. The others have the file open and `others` of them have
 * typed in it, elsewhere. The new line, as everybody then has it.
 */
export const replaceLine = (open: number, others: number) => {
  const docs = watch(replicas('{\n  "name": "Ada",\n  "age": 36,\n  "town": "London"\n}\n', open), PLAIN);
  const press = (doc: Y.Doc, act: (text: Y.Text) => void) => {
    act(doc.getText("content"));
    settleAll(docs);
  };
  docs.slice(1, 1 + others).forEach((doc) => press(doc, (text) => text.insert(text.toString().indexOf("London"), "x")));
  const at = textOf(docs[0]).indexOf('"age"');
  const line = '"born": 1815,';
  [...line].forEach((letter, n) => press(docs[0], (text) => text.insert(at + n, letter)));
  press(docs[0], (text) => text.delete(at + line.length, '"age": 36,'.length));
  press(docs[0], (text) => text.delete(at - 2, 2));
  const texts = docs.map(textOf);
  return { line: texts[0].split("\n")[2], agree: new Set(texts).size === 1 };
};

/**
 * Two people set one number at once and leave before either hears, so nobody
 * was there to settle it. Somebody opens the file, and types elsewhere in it
 * first or doesn't. What it then says.
 */
export const leftBroken = (types: boolean) => {
  const [a, b] = replicas('{"n": 10, "s": "t"}', 2);
  perform(a, { path: ["n"], over: "20" });
  perform(b, { path: ["n"], over: "30" });
  syncAll([a, b]);
  const late = new Y.Doc();
  Y.applyUpdate(late, Y.encodeStateAsUpdate(a));
  watch([late], PLAIN);
  if (!types) settleOne(late);
  perform(late, { path: ["s"], typedText: "!", at: 1 });
  settleOne(late);
  return textOf(late);
};

/**
 * Two people type in one string at once, or one of them types in a word that
 * the other removes. Then one begins an entry above it and leaves it there,
 * with a quote open. What is left of the string.
 */
export const leftOpenAbove = (how: "in one place" | "in a removed word") => {
  const docs = watch(replicas('{\n  "a": 1,\n  "s": "one two three"\n}\n', 2), PLAIN);
  const [a, b] = docs;
  if (how === "in one place") perform(a, { path: ["s"], typedText: "Ada ", at: 4 });
  else perform(a, { path: ["s"], erase: 4, at: 4 });
  perform(b, { path: ["s"], typedText: "Ben ", at: how === "in one place" ? 4 : 6 });
  settleAll(docs);
  [...'\n  "note": "half a li'].forEach((letter, n) => {
    a.getText("content").insert(1 + n, letter);
    settleAll(docs);
  });
  return textOf(b).split("\n")[3].trim();
};

/**
 * People each set one of two values, or remove the first, hearing one another
 * in any order and settling as they hear: so each copy knows of other things
 * that crossed, and settles something else. How many sessions ended with
 * different texts, and whether no more than `most` ended with a text that
 * doesn't read or with a value that nobody set.
 */
export const setInAnyOrder = (people: number, sessions: number, most: number) => {
  let [diverged, wrong] = [0, 0];
  for (let seed = 1; seed <= sessions; seed++) {
    const next = random(seed * 104729);
    const docs = watch(replicas('{"a": 10, "b": "old", "c": 0}', people), PLAIN);
    const [as, bs] = [new Set<Json>([10]), new Set<Json>(["old"])];
    for (let step = 0; step < 4 * people; step++) {
      const [who, other] = [Math.floor(next() * people), Math.floor(next() * people)];
      const act = next();
      const value = 100 + step * 10 + who;
      if (act < 0.25 && perform(docs[who], { path: ["a"], op: "set", value })) as.add(value);
      else if (act < 0.5 && perform(docs[who], { path: ["b"], op: "set", value: `v${value}` })) bs.add(`v${value}`);
      else if (act > 0.97) perform(docs[who], { path: ["a"], op: "remove" });
      if (who !== other) exchange(docs[other], docs[who]);
      if (next() < 0.7) settleOne(docs[who]);
    }
    settleAll(docs);
    const texts = docs.map(textOf);
    const { a, b, c } = clean(texts[0]) ? (JSON.parse(texts[0]) as Record<string, Json>) : {};
    if (new Set(texts).size > 1) diverged++;
    else if (c !== 0 || (a !== undefined && !as.has(a)) || !bs.has(b)) wrong++;
  }
  return { diverged, fewWrong: wrong <= most };
};

/** A line typed above an old one, the old one deleted, the indentation taken back, and the file closed there. The line, opened again. */
export const leftHalfWritten = () => {
  const [host, one] = replicas('{\n  "name": "Ada",\n  "age": 36,\n  "town": "London"\n}\n', 2);
  const text = one.getText("content");
  const at = text.toString().indexOf('"age"');
  [...'"born": 18'].forEach((letter, n) => text.insert(at + n, letter));
  text.delete(at + 10, '"age": 36,'.length);
  text.delete(at - 2, 2);
  exchange(one, host);
  const again = new Y.Doc();
  Y.applyUpdate(again, Y.encodeStateAsUpdate(host));
  watch([again], PLAIN);
  settleOne(again);
  return textOf(again).split("\n")[2];
};
