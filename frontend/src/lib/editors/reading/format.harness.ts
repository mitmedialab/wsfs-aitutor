/** What `format.ts`'s tests call. Imported by `format.ts` as a type only. */
import * as Y from "yjs";

import { JsonDocument, layout, type DocEdit } from "../../json/document";
import { valueOf, type Json } from "../../json/parse";
import { READING, parseChoices, describe, letter, type Block, type Reading } from "./format";

const exercise = (id: string, kind: Block["kind"], prompt: string, options: [string, boolean, string][] = [], expected = ""): Block => ({
  id,
  kind,
  text: "",
  prompt,
  options: options.map(([text, correct, why]) => ({ text, correct, why })),
  expected,
  answer: "",
  checked: false,
});

/** A small reading, made up, every answer empty: a starter file. */
export const SAMPLE: Reading = {
  title: "Lists",
  blocks: [
    { ...exercise("t1", "text", ""), text: "## Lists\n\nA list is written in square brackets." },
    exercise("c1", "choice", "What is `[1, 2][0]`?", [
      ["2", false, "Counting starts at 0."],
      ["1", true, ""],
    ]),
    exercise("m1", "multi", "Which are lists?", [
      ["[1]", true, ""],
      ["(1,)", false, "A tuple."],
      ["[]", true, ""],
    ]),
    exercise("s1", "short", "What does `len([5, 6])` give?", [], "2"),
    exercise("k1", "code", "Print the list `xs`.", [], "print(xs)"),
  ],
};

/** The starter file's text, as `begin` lays a document out. */
export const START = `${layout(SAMPLE as unknown as Json)}\n`;

type Person = { doc: Y.Doc; text: Y.Text; reading: JsonDocument<Reading> };

const people = (count: number): Person[] => {
  const docs = Array.from({ length: count }, (_, n) => {
    const doc = new Y.Doc();
    doc.clientID = n + 1;
    return doc;
  });
  docs[0].getText("content").insert(0, START);
  for (const doc of docs.slice(1)) Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[0]));
  return docs.map((doc) => ({
    doc,
    text: doc.getText("content"),
    // Settled when the test says, as a frame would.
    reading: new JsonDocument(doc.getText("content"), READING, { schedule: () => {} }),
  }));
};

const exchange = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

/** Everybody hears everybody and settles, until nothing more happens. */
const settleAll = (all: Person[]) => {
  let hasRepaired = false;
  for (let round = 0; round < 8; round++) {
    for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
    const before = all.map((one) => one.text.toString()).join("\u0000");
    for (const one of all) one.reading.flush();
    if (all.map((one) => one.text.toString()).join("\u0000") === before) {
      if (hasRepaired) return;
      hasRepaired = true;
      for (const one of all) one.reading.repair();
    }
  }
};

/** Something a student (or the tutor) does in a reading. */
export type Act =
  | { pick: string; option: number }
  | { type: string; exercise: string; at: number }
  | { check: string }
  | { tutor: DocEdit[] };

/** The reading as the person's editor reads it now, straight from the text. */
const now = (person: Person): Reading => {
  const projection = person.reading.projection;
  return projection.root !== undefined && projection.problems.length === 0 ? READING.read(valueOf(projection.root)) : person.reading.value;
};
const indexOf = (person: Person, id: string) => now(person).blocks.findIndex((block) => block.id === id);

/** Do `act` as `ReadingView` does: a pick sets the answer's letters, typing is a keystroke at a time. */
export const perform = (person: Person, act: Act): boolean => {
  const { reading } = person;
  const uncheck = (index: number) =>
    now(person).blocks[index].checked ? [{ op: "set" as const, path: ["blocks", index, "checked"], value: false }] : [];
  if ("pick" in act) {
    const index = indexOf(person, act.pick);
    if (index < 0) return false;
    const block = now(person).blocks[index];
    const one = letter(act.option);
    const picks = parseChoices(block.answer);
    if (picks.has(one)) picks.delete(one);
    else picks.add(one);
    const answer = block.kind === "choice" ? one : [...picks].sort().join(",");
    return reading.edit([{ op: "set", path: ["blocks", index, "answer"], value: answer }, ...uncheck(index)]).ok;
  }
  if ("type" in act) {
    let at = act.at;
    for (const char of act.type) {
      const index = indexOf(person, act.exercise);
      if (index < 0) return false;
      const oldAnswer = now(person).blocks[index].answer;
      const where = Math.min(at, oldAnswer.length);
      if (!reading.type(["blocks", index, "answer"], oldAnswer.slice(0, where) + char + oldAnswer.slice(where), oldAnswer).ok) return false;
      const uncheckEdits = uncheck(index);
      if (uncheckEdits.length > 0) reading.edit(uncheckEdits);
      at = where + 1;
    }
    return true;
  }
  if ("check" in act) {
    const index = indexOf(person, act.check);
    return index >= 0 && reading.edit([{ op: "set", path: ["blocks", index, "checked"], value: true }]).ok;
  }
  return reading.edit(act.tutor, "tutor").ok;
};

/**
 * One student answering, as the view does: the lines of the file's text that
 * are not the starter's any more -- THE CLAIM is that answering an exercise
 * changes its `answer` line and, once checked, its `checked` line, and no
 * other. `lines` is whether the file has as many lines as the starter.
 */
export const changedLines = (...acts: Act[]) => {
  const [one] = people(1);
  for (const act of acts) perform(one, act);
  one.reading.flush();
  const before = START.split("\n");
  const after = one.text.toString().split("\n");
  return { lines: after.length === before.length, changedLines: after.filter((line, n) => line !== before[n]).map((line) => line.trim()) };
};

/** Whether a reading's text is one this format writes: parses, and every block reads back. */
const valid = (text: string): string | true => {
  let value: { blocks?: unknown[] };
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `does not parse: ${String(error)}`;
  }
  if (!Array.isArray(value.blocks)) return "no blocks";
  const reading = READING.read(value as Json);
  return reading.blocks.length === value.blocks.length || `${value.blocks.length - reading.blocks.length} blocks do not read`;
};

/** Two tabs (or a tab and the tutor) each do one thing before hearing the other; then both hear and settle. */
export const together = (a: Act, b: Act) => {
  const all = people(2);
  perform(all[0], a);
  perform(all[1], b);
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  const reading = now(all[0]);
  return {
    same: new Set(texts).size === 1,
    valid: valid(texts[0]),
    answers: Object.fromEntries(reading.blocks.filter((block) => block.answer !== "").map((block) => [block.id, block.answer])),
    checkedIds: reading.blocks.filter((block) => block.checked).map((block) => block.id),
  };
};

/** What the tutor is told about `SAMPLE` once these are done. */
export const describeAfter = (...acts: Act[]) => {
  const [one] = people(1);
  for (const act of acts) perform(one, act);
  one.reading.flush();
  return describe(one.reading.value).split("\n");
};
