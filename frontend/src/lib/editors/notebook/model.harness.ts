/** What `model.ts`'s tests call. Imported by `model.ts` as a type only. */
import * as Y from "yjs";
import { Ledger, countLost, total, type Account } from "../../json/ledger.harness";
import { exchange, hearAll, hearSome, leaveHalfDone, openTogether, settleAll as settle, tryPairs, type ByHand, type Person as PersonWith } from "../../json/people.harness";

import { random } from "../../json/parse.harness";
import { NotebookText, type Cell } from "./model";

/** A notebook as Jupyter saves one: three cells, one-space indent. */
export const START = JSON.stringify(
  {
    cells: [
      {
        cell_type: "markdown",
        id: "intro",
        metadata: {},
        source: ["# Title\n", "Some words."],
      },
      {
        cell_type: "code",
        execution_count: 1,
        id: "load",
        metadata: {},
        outputs: [
          { name: "stdout", output_type: "stream", text: ["loaded\n"] },
        ],
        source: ["import math\n", "x = 1\n", "print('loaded')"],
      },
      {
        cell_type: "code",
        execution_count: null,
        id: "plot",
        metadata: {},
        outputs: [],
        source: ["y = x + 1"],
      },
    ],
    metadata: {
      kernelspec: {
        display_name: "Python 3",
        language: "python",
        name: "python3",
      },
    },
    nbformat: 4,
    nbformat_minor: 5,
  },
  null,
  1,
);

type Person = PersonWith<{ notebook: NotebookText }>;

const people = (count: number, initial = START, ledger?: Ledger): Person[] =>
  openTogether(count, initial, (text) => ({ notebook: new NotebookText(text) }), ledger);

const settleAll = (all: Person[], ledger?: Ledger) => settle(all, (one) => one.notebook, ledger);

/** Something a person does to a notebook. */
export type Act =
  | { type: string; cell: string; at: number }
  | { erase: number; cell: string; at: number }
  | { add: string | null; kind?: Cell["kind"]; source?: string }
  | { remove: string }
  | { move: string; by: -1 | 1 }
  | { kind: Cell["kind"]; cell: string }
  | { run: string; output: string }
  | { raw: string; at: string };

/** Do `act` as the notebook view would -- typing a keystroke at a time -- or, for `raw`, as Monaco would. */
export const perform = (person: Person, act: Act): boolean => {
  const { notebook, text } = person;
  const cellOf = (id: string) => notebook.cells.find((one) => one.id === id);
  if ("type" in act) {
    let at = act.at;
    for (const char of act.type) {
      const cell = cellOf(act.cell);
      if (cell === undefined || cell.held) return false;
      const where = Math.min(at, cell.source.length);
      if (
        !notebook.setSource(
          cell.id,
          cell.source.slice(0, where) + char + cell.source.slice(where),
          cell.source,
        )
      )
        return false;
      at = where + 1;
    }
    return true;
  }
  if ("erase" in act) {
    for (let n = 0; n < act.erase; n++) {
      const cell = cellOf(act.cell);
      if (cell === undefined || cell.held || cell.source.length === 0)
        return false;
      const where = Math.min(act.at, cell.source.length - 1);
      if (
        !notebook.setSource(
          cell.id,
          cell.source.slice(0, where) + cell.source.slice(where + 1),
          cell.source,
        )
      )
        return false;
    }
    return true;
  }
  if ("add" in act)
    return (
      notebook.addCell(act.add ?? undefined, act.kind, act.source) !== undefined
    );
  if ("remove" in act) return notebook.removeCell(act.remove);
  if ("move" in act) return notebook.moveCell(act.move, act.by);
  if ("kind" in act) return notebook.setKind(act.cell, act.kind);
  if ("run" in act) {
    const cell = cellOf(act.run);
    if (cell === undefined) return false;
    return notebook.setOutputs(
      act.run,
      [{ name: "stdout", output_type: "stream", text: [act.output] }],
      (cell.count ?? 0) + 1,
    );
  }
  // Typing into the file's text in Monaco: after the first occurrence of `at`, a keystroke at a time.
  const offset = text.toString().indexOf(act.at);
  if (offset < 0) return false;
  for (let n = 0; n < act.raw.length; n++)
    text.insert(offset + act.at.length + n, act.raw[n]);
  return true;
};

/** Whether a notebook's text is one Jupyter would open: parses, cells with unique ids, each its kind's fields. */
export const valid = (text: string): string | undefined => {
  let notebook: { cells?: Record<string, unknown>[]; nbformat?: number };
  try {
    notebook = JSON.parse(text);
  } catch (error) {
    return `does not parse: ${String(error)}`;
  }
  if (!Array.isArray(notebook.cells)) return "no cells";
  const ids = new Set<string>();
  for (const cell of notebook.cells) {
    if (typeof cell.id !== "string" || ids.has(cell.id))
      return `cell id ${String(cell.id)} missing or twice`;
    ids.add(cell.id);
    if (!["code", "markdown", "raw"].includes(cell.cell_type as string))
      return `cell ${cell.id} has no kind`;
    const source = cell.source;
    if (!(
      typeof source === "string" ||
      (Array.isArray(source) &&
        source.every((line) => typeof line === "string"))
    ))
      return `cell ${cell.id} source is not text`;
    if (
      cell.cell_type === "code" &&
      (!Array.isArray(cell.outputs) || !("execution_count" in cell))
    )
      return `code cell ${cell.id} without outputs`;
    if (cell.cell_type !== "code" && "outputs" in cell)
      return `${String(cell.cell_type)} cell ${cell.id} with outputs`;
  }
  if (notebook.nbformat !== 4) return "nbformat is not 4";
  return undefined;
};

const sources = (person: Person) =>
  Object.fromEntries(
    person.notebook.cells.map((cell) => [cell.id, cell.source]),
  );

/** Each person does one thing before hearing the others; then all hear and settle. */
export const together = (...acts: Act[]) => {
  const all = people(acts.length);
  acts.forEach((act, n) => perform(all[n], act));
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  return {
    same: new Set(texts).size === 1,
    valid: valid(texts[0]) ?? true,
    sources: sources(all[0]),
    ids: all[0].notebook.cells.map((cell) => cell.id),
  };
};

/** What several people at once left in a notebook: somebody else writes it while this person types a letter there and takes it back. */
const storm = (one: { doc: Y.Doc; text: Y.Text }, write: (text: Y.Text) => void) => {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(one.doc));
  for (const text of [one.text, other.getText("content")]) {
    text.insert(text.length, " ");
    text.delete(text.length - 1, 1);
  }
  write(other.getText("content"));
  Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(other));
};

/**
 * A copy of a cell left after the list's `]`, with a comma on its own -- a
 * browser storm's stored file, four people: `]{ ...a copy of "plot", its
 * source emptied... }, ,` before `"metadata"`. Settling keeps it (it is a
 * cell), and nothing writes the file again: whether the copy is all still
 * there to be put right by hand, beside the cells as they were.
 */
export const strandedCopy = () => {
  const [one] = people(1);
  const copy = `{\n   "cell_type": "code",\n   "execution_count": null,\n   "id": "plot",\n   "metadata": {},\n   "outputs": [],\n   "source": []\n  },\n  ,`;
  const text = one.text.toString();
  const close = text.indexOf("\n ],\n");
  storm(one, (shared) => {
    shared.insert(close + 3, copy);
    shared.delete(close + 3 + copy.length, 1);
  });
  const brokenText = one.text.toString();
  for (let n = 0; n < 5; n++) one.notebook.flush();
  return {
    broken: brokenText.includes(" ]{"),
    isAsItWas: one.text.toString() === brokenText,
    cells: one.notebook.cells.map((cell) => `${cell.id}: ${cell.source}`),
  };
};

/**
 * Ways a storm leaves a file that taking commas and copies away doesn't put right,
 * each written over the starting notebook, then settled as the clients do:
 * whether Jupyter would open it, the cells, and which of the storm's lines
 * and cells are gone from the text.
 */
export const leftovers = () => {
  const cells = START.slice(START.indexOf('"cells": [') + 10, START.indexOf("\n ],\n"));
  const plot = cells.slice(cells.lastIndexOf("  {"));
  const tail = START.slice(START.indexOf('\n "metadata"'));
  const cases: Record<string, string> = {
    // every cell removed while somebody typed in a line of one
    lonely: `{\n "cells": [\n    "x = 1\\n"\n ],${tail}`,
    // the file's own keys taken with the end of the list
    wiped: `{\n "cells": [${cells}\n ]\n}\n`,
    // both of the list's brackets taken
    unlisted: `{\n "cells": \n${plot}\n ,${tail}`,
    // a cell after the file's closing brace
    after: `{\n "cells": [${cells.slice(0, cells.lastIndexOf(",\n  {"))}\n ],${tail.trimEnd()},\n${plot}\n`,
  };
  return Object.fromEntries(
    Object.entries(cases).map(([name, text]) => {
      const [one] = people(1, START);
      storm(one, (shared) => {
        shared.delete(0, shared.length);
        shared.insert(0, text);
      });
      for (let n = 0; n < 5; n++) one.notebook.flush();
      const after = one.text.toString();
      return [
        name,
        {
          opens: valid(after) === undefined,
          ids: one.notebook.cells.map((cell) => cell.id).join(" "),
          gone: text.split("\n").filter((line) => /\w/.test(line) && !after.includes(line.trim())),
        },
      ];
    }),
  );
};

export const keystroke = () => {
  const [one] = people(1);
  const before = one.text.toString();
  perform(one, { type: "!", cell: "plot", at: 9 });
  const mid = one.text.toString();
  perform(one, { type: "\n", cell: "load", at: 6 });
  const after = one.text.toString();
  const delta = (a: string, b: string) => {
    let start = 0;
    while (a[start] === b[start]) start++;
    let tail = 0;
    while (tail < a.length - start && a.at(-1 - tail) === b.at(-1 - tail))
      tail++;
    return {
      removedText: a.slice(start, a.length - tail),
      insertedText: b.slice(start, b.length - tail),
    };
  };
  return {
    character: delta(before, mid),
    enter: delta(mid, after),
    lines: (JSON.parse(after) as { cells: { source: string[] }[] }).cells[1]
      .source,
  };
};

/**
 * A keystroke in a cell whose lines the file lays out unevenly, as the text
 * editor or a merge can leave them -- a blank line between two (`load`), one
 * written with an escape where Jupyter would not (`load`), a line not ending
 * in its newline (`plot`): what the file has removed and inserted.
 */
export const keystrokeInLayout = (cell: "load" | "plot", type: string, at: number) => {
  const uneven = START.replace(
    '"source": [\n    "import math\\n",\n    "x = 1\\n",\n',
    '"source": [\n    "import m\\u0061th\\n",\n    "x = 1\\n",\n   \n',
  ).replace('"y = x + 1"', '"y = ",\n    "x + 1"');
  const [one] = people(1, uneven);
  const before = one.text.toString();
  perform(one, { type, cell, at });
  const after = one.text.toString();
  let start = 0;
  while (before[start] === after[start]) start++;
  let tail = 0;
  while (tail < before.length - start && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return { removedText: before.slice(start, before.length - tail), insertedText: after.slice(start, after.length - tail) };
};

/** Things one person can do to `START`, covering every kind of act on every cell and edge. */
const ACTS: Act[] = [
  { type: "ab", cell: "load", at: 0 },
  { type: "zz", cell: "load", at: 12 },
  { type: "\n", cell: "load", at: 12 },
  { type: "Q", cell: "plot", at: 9 },
  { erase: 2, cell: "load", at: 10 },
  { add: null },
  { add: "intro", kind: "markdown", source: "new" },
  { add: "plot" },
  { add: "load", source: "z = 3" },
  { remove: "intro" },
  { remove: "load" },
  { remove: "plot" },
  { move: "load", by: -1 },
  { move: "plot", by: -1 },
  { move: "intro", by: 1 },
  { kind: "markdown", cell: "load" },
  { kind: "code", cell: "intro" },
  { run: "load", output: "again\n" },
  { run: "plot", output: "2\n" },
  { raw: "hi ", at: '"y = ' },
  { raw: '"tags": []', at: '"metadata": {' },
];

/** Every ordered pair of `ACTS` at once: those that did not end as one valid notebook. */
export const everyPair = () =>
  tryPairs(ACTS, (a, b) => {
    const result = together(a, b);
    if (!result.same) return "diverged";
    return result.valid === true ? undefined : String(result.valid);
  });

/** A random act on whatever the notebook says now. */
const randomAct = (person: Person, next: () => number): Act | undefined => {
  const cells = person.notebook.cells;
  // An empty notebook: what anybody does is add a cell, as the view offers.
  if (cells.length === 0) return { add: null };
  const cell = cells[Math.floor(next() * cells.length)];
  const roll = next();
  const at = Math.floor(next() * (cell.source.length + 1));
  if (roll < 0.4)
    return {
      type: ["a", "bc", "\n", "x = 1\n", "é"][Math.floor(next() * 5)],
      cell: cell.id,
      at,
    };
  if (roll < 0.5)
    return { erase: 1 + Math.floor(next() * 3), cell: cell.id, at };
  if (roll < 0.6)
    return {
      add: next() < 0.2 ? null : cell.id,
      kind: next() < 0.3 ? "markdown" : "code",
    };
  if (roll < 0.68) return { remove: cell.id };
  if (roll < 0.76) return { move: cell.id, by: next() < 0.5 ? -1 : 1 };
  if (roll < 0.82)
    return {
      kind: (["code", "markdown"] as const)[Math.floor(next() * 2)],
      cell: cell.id,
    };
  if (roll < 0.94)
    return { run: cell.id, output: `${Math.floor(next() * 100)}\n` };
  return {
    raw: "q",
    at: `"id": "${cell.id}",\n   "metadata": {},\n   "source": [\n    "`,
  };
};

/**
 * THE PROPERTY: two to five people working in one notebook for `rounds`
 * rounds, hearing each other at the rate `hear`, every client settling. At
 * the end everybody holds the same text, and Jupyter would open it. The
 * sessions that did not, with why.
 */
export const soak = (
  seeds: number,
  rounds: number,
  hear: number,
  crowd?: number,
  from = 1,
) => {
  const bad: string[] = [];
  for (let seed = from; seed < from + seeds; seed++) {
    const next = random(seed * 104729);
    const count = crowd ?? 2 + (seed % 4);
    const all = people(count);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        const act = randomAct(person, next);
        if (act !== undefined) perform(person, act);
      }
      hearSome(all, next, hear, (to) => to.notebook.flush());
    }
    settleAll(all);
    const texts = all.map((one) => one.text.toString());
    if (new Set(texts).size !== 1) bad.push(`seed ${seed}: diverged`);
    else {
      const why = valid(texts[0]);
      if (why !== undefined) bad.push(`seed ${seed}: ${why}`);
    }
  }
  return bad;
};

/** How a soak ends: none diverged, and no more than `most` sessions invalid. */
export const holdsUp = (
  seeds: number,
  rounds: number,
  hear: number,
  most: number,
  crowd?: number,
) => {
  const bad = soak(seeds, rounds, hear, crowd);
  return {
    divergences: bad.filter((one) => one.endsWith("diverged")).length,
    fewInvalid: bad.length <= most,
  };
};

/** The final texts of the soak's invalid sessions, for looking at. */
export const soakTexts = (
  seeds: number,
  rounds: number,
  hear: number,
  crowd?: number,
  from = 1,
) => {
  const out: [number, string][] = [];
  for (let seed = from; seed < from + seeds; seed++) {
    const next = random(seed * 104729);
    const count = crowd ?? 2 + (seed % 4);
    const all = people(count);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        const act = randomAct(person, next);
        if (act !== undefined) perform(person, act);
      }
      hearSome(all, next, hear, (to) => to.notebook.flush());
    }
    settleAll(all);
    const text = all[0].text.toString();
    if (valid(text) !== undefined) out.push([seed, text]);
  }
  return out;
};

/** Two acts at once, with what the detectors see in the merge -- for finding out why a pair ends badly. */
export const explain = async (a: Act, b: Act) => {
  const { conflictsIn, forksIn, straysIn } = await import("../../json/shared");
  const [one, two] = people(2);
  perform(one, a);
  perform(two, b);
  exchange(one.doc, two.doc);
  exchange(two.doc, one.doc);
  const mergedText = one.text.toString();
  const stateVector = {
    conflicts: conflictsIn(one.text).map((c) =>
      c.runs.map((r) => `${r.client}:${r.text}`),
    ),
    forks: forksIn(one.text).map((c) =>
      c.runs.map((r) => `${r.client}:${r.text}`),
    ),
    strays: straysIn(one.text).map((c) => c.runs[0].text),
  };
  settleAll([one, two]);
  return { mergedText, findings: stateVector, settledText: one.text.toString() };
};

/**
 * What a soak loses: sessions where a cell's text vanished that nobody
 * removed -- measured as the final notebook holding less source text than
 * a quarter of what was typed into cells that still exist. For finding
 * cascades, not for asserting.
 */
export const wipes = (
  seeds: number,
  rounds: number,
  hear: number,
  crowd = 2,
) => {
  const failures: string[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const next = random(seed * 7727);
    const all = people(crowd);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        const act = randomAct(person, next);
        if (act !== undefined) perform(person, act);
      }
      hearSome(all, next, hear, (to) => to.notebook.flush());
    }
    settleAll(all);
    const cells = all[0].notebook.cells;
    if (valid(all[0].text.toString()) !== undefined)
      failures.push(
        `seed ${seed}: ${cells.length} cells, ${valid(all[0].text.toString()) ?? "valid"}`,
      );
  }
  return failures;
};

/** The first settling round in a session that took cells away or broke a valid file, with what it saw. */
export const firstLoss = async (
  seed: number,
  rounds: number,
  hear: number,
  crowd = 2,
) => {
  const { conflictsIn, forksIn, straysIn } = await import("../../json/shared");
  const next = random(seed * 7727);
  const all = people(crowd);
  for (let round = 0; round < rounds; round++) {
    for (const person of all) {
      const act = randomAct(person, next);
      if (act !== undefined) perform(person, act);
    }
    for (const from of all)
      for (const to of all) {
        if (from === to || next() >= hear) continue;
        const inputsValid =
          valid(from.text.toString()) === undefined &&
          valid(to.text.toString()) === undefined;
        const sides = [from.text.toString(), to.text.toString()];
        exchange(from.doc, to.doc);
        const before = to.text.toString();
        const cellsBefore = to.notebook.cells.length;
        const stateVector = {
          conflicts: conflictsIn(to.text).map((c) =>
            c.runs.map((r) => `${r.client}:${JSON.stringify(r.text)}`),
          ),
          forks: forksIn(to.text).map((c) =>
            c.runs.map((r) => `${r.client}:${JSON.stringify(r.text)}`),
          ),
          strays: straysIn(to.text).map((c) =>
            JSON.stringify(c.runs[0].text),
          ),
        };
        to.notebook.flush();
        const after = to.text.toString();
        const hasLostCells =
          to.notebook.cells.length < cellsBefore - 0 && before !== after;
        if (
          (hasLostCells && valid(before) === undefined) ||
          (valid(before) === undefined && valid(after) !== undefined) ||
          (inputsValid && valid(after) !== undefined)
        )
          return {
            round,
            sides,
            before,
            after,
            findings: stateVector,
            cells: [cellsBefore, to.notebook.cells.length],
          };
      }
  }
  return undefined;
};

/**
 * One soak session replayed, saying the first round after which a client's
 * notebook has a cell with no id: the acts of that round, and the cell. For
 * looking into the soak's "cell id missing" endings.
 */
export const firstIdless = (
  seed: number,
  rounds: number,
  hear: number,
  crowd: number,
  /** What to look for instead of an id-less cell: anything truthy is found. */
  look?: (text: string) => unknown,
) => {
  const next = random(seed * 104729);
  const all = people(crowd);
  const idless = (text: string) => {
    try {
      return (JSON.parse(text).cells as Record<string, unknown>[]).find((cell) => typeof cell.id !== "string");
    } catch {
      return undefined;
    }
  };
  for (let round = 0; round < rounds; round++) {
    const acts: string[] = [];
    const before = all.map((one) => one.text.toString());
    for (const [n, person] of all.entries()) {
      if (next() < 0.3) continue;
      const act = randomAct(person, next);
      if (act !== undefined) {
        perform(person, act);
        acts.push(`${n}: ${JSON.stringify(act)}`);
      }
    }
    hearSome(all, next, hear, (to) => to.notebook.flush());
    const match = all.map((one) => (look ?? idless)(one.text.toString())).find(Boolean);
    if (match) return { round, acts, cell: match, before, after: all.map((one) => one.text.toString()) };
  }
  return undefined;
};

/** `crowd` people each add a cell at the top at once, and hear each other: what the notebook is then. */
export const topTogether = (crowd: number, then?: Act) => {
  const all = people(crowd);
  for (const person of all) perform(person, { add: null } as Act);
  if (then) perform(all[0], then);
  for (let round = 0; round < 3; round++)
    for (const from of all)
      for (const to of all) {
        if (from === to) continue;
        exchange(from.doc, to.doc);
        to.notebook.flush();
      }
  const text = all[0].text.toString();
  const same = all.every((one) => one.text.toString() === text);
  try {
    const cells = JSON.parse(text).cells as Record<string, unknown>[];
    return { same, cells: cells.length, idless: cells.filter((cell) => typeof cell.id !== "string").length, text: "" };
  } catch (error) {
    return { same, cells: -1, idless: -1, text: `${String(error)}\n${text.slice(0, 600)}` };
  }
};

/**
 * What became of everybody's typing in `seeds` soaks (see `Ledger`): every
 * letter typed is used once, so each is kept, deleted by somebody who meant
 * to, gone with the cell it was typed into -- or LOST.
 */
export const losses = (
  seeds: number,
  rounds: number,
  hear: number,
  crowd: number,
  from = 1,
  /** Told each thing done, for finding where something went. */
  watch?: (label: string, texts: string[]) => void,
): Account => {
  const accounts: Account[] = [];
  for (let seed = from; seed < from + seeds; seed++) {
    const next = random(seed * 104729);
    const ledger = new Ledger();
    const all = people(crowd, START, ledger);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        const act = randomAct(person, next);
        if (act === undefined) continue;
        let performedAct: Act = act;
        if ("type" in act) {
          ledger.cause = "type";
          perform(person, (performedAct = { ...act, type: ledger.freshen(act.type, act.cell) }));
        } else if ("raw" in act) {
          ledger.cause = "raw";
          perform(person, (performedAct = { ...act, raw: ledger.freshen(act.raw, /"id": "([^"]+)"/.exec(act.at)?.[1] ?? null) }));
        } else {
          ledger.cause = "erase" in act ? "erase" : "remove" in act ? "remove" : "move" in act ? "move" : "other";
          // What they had seen when they did it -- if they could: moving the top one up does nothing.
          const stateVector = Y.encodeStateVector(person.doc);
          if (perform(person, act)) {
            if ("remove" in act) ledger.recordDestruction(act.remove, "remove", stateVector);
            if ("move" in act) ledger.recordDestruction(act.move, "move", stateVector);
          }
        }
        watch?.(`${round} c${person.doc.clientID} ${JSON.stringify(performedAct)}`, all.map((one) => one.text.toString()));
      }
      hearSome(all, next, hear, (to, from) => {
        ledger.cause = "settle";
        to.notebook.flush();
        watch?.(`${round} c${to.doc.clientID} hears c${from.doc.clientID}`, all.map((one) => one.text.toString()));
      });
    }
    settleAll(all, ledger);
    watch?.("all settled", all.map((one) => one.text.toString()));
    const final = all[0].text.toString();
    const ids = new Set(all[0].notebook.cells.map((cell) => cell.id));
    accounts.push(ledger.account(final, (container) => ids.has(container)));
  }
  return total(accounts);
};

/** A loss soak, as the tests check it: no more than `most` characters lost. */
export const fewLost = (seeds: number, rounds: number, hear: number, crowd: number, most: number) => {
  const account = losses(seeds, rounds, hear, crowd);
  return { lossWithinBound: countLost(account) <= most || `${countLost(account)} lost of ${account.typed}: ${account.examples.join("; ")}` };
};

/** Every cell removed in turn, the last one included: what each removal answered, and the cells left. */
export const removeToTheLast = () => {
  const [one] = people(1);
  const answers = ["intro", "plot", "load"].map((id) => one.notebook.removeCell(id));
  return { answers, cellsLeft: one.notebook.cells.map((cell) => cell.id) };
};

/**
 * A cell added between two others that are then removed, and cleared by one
 * person as the other types in it: whether everybody has one valid notebook,
 * and what is in the cell.
 */
export const clearedWhileTyped = (typed: string, clears: 0 | 1) => {
  const all = people(2);
  const id = all[0].notebook.addCell("load", "code", "x = 1")!;
  settleAll(all);
  for (const neighbor of ["load", "plot"]) {
    perform(all[0], { remove: neighbor });
    settleAll(all);
  }
  perform(all[clears], { erase: 5, cell: id, at: 0 });
  perform(all[1 - clears], { type: typed, cell: id, at: 3 });
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  return { same: texts[0] === texts[1], valid: valid(texts[0]) ?? true, source: all[0].notebook.cells.find((cell) => cell.id === id)?.source };
};

/**
 * Two people type in a new cell, the second beginning before the first is
 * heard, and settling comes only every third key: how many keys were refused,
 * and the letters there at the end.
 */
export const newCellTogether = () => {
  const all = people(2);
  const id = all[0].notebook.addCell("load", "code")!;
  settleAll(all);
  let refused = 0;
  const press = (one: Person, key: string) => {
    const { source } = one.notebook.cells.find((cell) => cell.id === id)!;
    if (!one.notebook.setSource(id, source + key, source)) refused++;
  };
  [..."abcdefgh"].forEach((key, n) => {
    press(all[0], key);
    if (n < 4) press(all[1], "\nxyz"[n]);
    hearAll(all);
    if (n % 3 === 2) settleAll(all);
  });
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  const { source } = all[0].notebook.cells.find((cell) => cell.id === id)!;
  return { same: texts[0] === texts[1], valid: valid(texts[0]) ?? true, refused, letters: [...source.replace(/\W/g, "")].sort().join("") };
};

/**
 * A code cell made markdown, then a run of it finishing: what the file's
 * cell then holds, and whether the run's outputs were written.
 */
export const makeMarkdown = () => {
  const [one] = people(1);
  const hasChangedKind = one.notebook.setKind("load", "markdown");
  const hasWrittenOutputs = one.notebook.setOutputs("load", [{ output_type: "stream", name: "stdout", text: ["late\n"] }], 2);
  const cell = (JSON.parse(one.text.toString()) as { cells: Record<string, unknown>[] }).cells[1];
  return { hasChangedKind, hasWrittenOutputs, keys: Object.keys(cell) };
};

/** `begin` on an empty file, then again on the notebook it wrote: what each answered, and whether the file is a notebook. */
export const beginTwice = () => {
  const doc = new Y.Doc();
  const text = doc.getText("file");
  const notebook = new NotebookText(text);
  const first = notebook.begin();
  const writtenText = text.toString();
  const again = notebook.begin();
  return { first, again, unchanged: text.toString() === writtenText, reading: notebook.reading.status, cells: notebook.cells.length };
};

/** Every kind of change made to a read-only notebook: whether the file's text is as it was. */
export const readOnly = () => {
  const doc = new Y.Doc();
  const text = doc.getText("file");
  text.insert(0, START);
  const notebook = new NotebookText(text, { readonly: true });
  notebook.setSource("plot", "y = 2");
  notebook.addCell("plot", "markdown", "# More");
  notebook.removeCell("intro");
  notebook.moveCell("plot", -1);
  notebook.setKind("load", "markdown");
  notebook.setOutputs("plot", [], 3);
  return { unchanged: text.toString() === START, cells: notebook.cells.map((cell) => cell.id) };
};

/**
 * One person writes in a notebook's text and stops half-way: whether it is all
 * still there once the notebook has settled.
 */
export const halfWritten = () => {
  const [one, other] = people(2);
  const at = one.text.toString().indexOf('"outputs"');
  one.text.insert(at, "2");
  hearAll([one, other]);
  const typed = one.text.toString();
  for (const { notebook } of [one, other]) notebook.flush();
  hearAll([one, other]);
  return one.text.toString() === typed;
};

/** What one person begins in a notebook's text, and leaves. */
const HALF_DONE = {
  "an id to type again": [{ find: '"id": "load"', skip: 6, remove: 6 }],
  "a new cell": [{ find: '"cells": [', skip: 10, type: '\n  {\n   "cell_type": "code",\n   "id": "mine",\n   "source": [\n    "a long line = 1\\n",\n    "and ano' }],
  "a line in place of another": [
    { find: '"id": "load",\n', skip: 12, remove: 1 },
    { find: '"x = 1\\n"', type: '"x = 2\\n",\n    ' },
    { find: '"x = 1\\n"', remove: 10 },
    { find: '  "x = 2\\n"', remove: 2 },
  ],
} satisfies Record<string, ByHand[]>;

/** That, `minutes` after two people typed in one line of another cell at once: what isn't as they left it (`leaveHalfDone`). */
export const halfDone = (what: keyof typeof HALF_DONE, minutes: number) =>
  leaveHalfDone(START, "Some words", minutes, HALF_DONE[what], (text) => ({ notebook: new NotebookText(text, { schedule: () => {} }) }), (one) => one.notebook);
