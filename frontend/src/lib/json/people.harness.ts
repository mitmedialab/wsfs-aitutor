/**
 * Several people with one document open, for the tests of every format: each
 * with a copy of their own, hearing the others when a test says, and
 * settling when it says. What they DO, and what is counted at the end, is
 * each format's own (`editors/<format>/format.harness.ts`).
 */
import * as Y from "yjs";
import type { Ledger } from "./ledger.harness";
import { random } from "./parse.harness";

/** One person: their copy, its text, and `editor`, whatever a format's tests open on it. */
export type Person<Editor> = { doc: Y.Doc; text: Y.Text } & Editor;
type Copy = { doc: Y.Doc; text: Y.Text };

/**
 * `count` people with `initial` open, their client ids 1, 2, 3... `open`
 * makes what each works through: with nothing scheduled, so that a test says
 * when each client reads and settles.
 */
export const openTogether = <Editor extends object>(count: number, initial: string, open: (text: Y.Text) => Editor, ledger?: Ledger): Person<Editor>[] => {
  const docs = Array.from({ length: count }, (_, n) => {
    // A ledger reads what was deleted, which garbage collection would have thrown away.
    const doc = new Y.Doc({ gc: ledger === undefined });
    doc.clientID = n + 1;
    return doc;
  });
  docs[0].getText("content").insert(0, initial);
  for (const doc of docs.slice(1)) exchange(docs[0], doc);
  docs.forEach((doc, n) => ledger?.watch(doc.getText("content"), n + 1));
  return docs.map((doc) => ({ doc, text: doc.getText("content"), ...open(doc.getText("content")) }));
};

/** `to` hears everything `from` has. */
export const exchange = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

/** Everybody hears everybody. */
export const hearAll = (all: Copy[]) => {
  for (const from of all) for (const to of all) if (from !== to) exchange(from.doc, to.doc);
};

/** Each hears each other one, or not, at the rate `hear`; `heard` is what the one who heard then does. */
export const hearSome = <P extends Copy>(all: P[], next: () => number, hear: number, heard: (to: P, from: P) => void) => {
  for (const from of all)
    for (const to of all) {
      if (from === to || next() >= hear) continue;
      exchange(from.doc, to.doc);
      heard(to, from);
    }
};

/** Everybody's text, as one string: whether anything changed. */
export const textsOf = (all: Copy[]) => all.map((one) => one.text.toString()).join("\u0000");

/** What settles a person's copy: a `JsonDocument`, which also fills in a value that is missing, or a `NotebookText`. */
type Settling = { flush(): unknown; fillIn?(): unknown };

/** Everybody hears everybody and settles, until nothing more happens. */
export const settleAll = <P extends Copy>(all: P[], editorOf: (one: P) => Settling, ledger?: Ledger) => {
  const settle = () => {
    if (ledger) ledger.cause = "settle";
    for (const one of all) editorOf(one).flush();
  };
  let last: string | undefined;
  let hasFilledIn = false;
  for (let round = 0; round < 8; round++) {
    // Hearing can write as well: typing carried into an item that was moved.
    hearAll(all);
    settle();
    const now = textsOf(all);
    if (now === last) {
      // Quiet, which filling in waits for.
      if (hasFilledIn) return;
      hasFilledIn = true;
      for (const one of all) editorOf(one).fillIn?.();
    }
    last = now;
  }
  hearAll(all);
  settle();
};

/** Every ordered pair of `acts` done at once: how many, and those `wrong` found something wrong with. */
export const tryPairs = <Act>(acts: readonly Act[], wrong: (a: Act, b: Act) => string | undefined) => {
  const bad: string[] = [];
  for (const a of acts)
    for (const b of acts) {
      const why = wrong(a, b);
      if (why !== undefined) bad.push(`${JSON.stringify(a)} + ${JSON.stringify(b)}: ${why}`);
    }
  return { tried: acts.length ** 2, bad };
};

/**
 * People who edit a document's text by hand, one at a time, each having heard
 * all the others did: lines typed above and below others, deleted, indented
 * and taken back, a few characters rubbed out, and undone. After every key each
 * copy settles, and so does one more, of somebody who only looks on.
 *
 * The first thing settling took out in each session that it took anything out
 * of: letters, or only commas. Nothing here was done at once.
 */
export const editInTurn = (people: number, sessions: number, source: string, open: (text: Y.Text) => Settling) => {
  const taken = { letters: 0, commas: 0, first: "" };
  for (let seed = 1; seed <= sessions; seed++) {
    const next = random(seed * 7919);
    const pick = (most: number) => Math.floor(next() * most);
    const all = openTogether(people + 1, source, (text) => ({ editor: open(text), hand: { by: text.doc!.clientID } }));
    const undos = all.map(({ text, hand }) => new Y.UndoManager(text, { trackedOrigins: new Set([hand]), captureTimeout: 0 }));
    let lost: string | undefined;
    const settle = () => {
      for (const { text, editor } of all) {
        const before = text.toString();
        editor.flush();
        editor.fillIn?.();
        const after = text.toString();
        if (after.length < before.length && lost === undefined) lost = `${JSON.stringify(before)} became ${JSON.stringify(after)}`;
      }
      hearAll(all);
    };
    /** One key pressed, which everybody hears of; false once something was taken out. */
    const press = (who: number, act: (text: Y.Text) => void) => {
      all[who].doc.transact(() => act(all[who].text), all[who].hand);
      hearAll(all);
      settle();
      return lost === undefined;
    };
    for (let turn = 0; turn < 12 * people && lost === undefined; turn++) {
      const who = pick(people);
      const said = all[who].text.toString();
      const lines = said.split("\n");
      const line = 1 + pick(lines.length - 3);
      const at = lines.slice(0, line).join("\n").length + 1;
      const [length, indent] = [lines[line].length, lines[line].length - lines[line].trimStart().length];
      const property = `"key${turn}": ${pick(100)},`;
      const type = (from: number, words: string) => [...words].every((letter, n) => press(who, (text) => text.insert(from + n, letter)));
      const act = pick(7);
      if (act === 0) type(at + indent, `${property}\n${" ".repeat(indent)}`);
      else if (act === 1) type(at + length, `\n${" ".repeat(indent)}${property}`);
      else if (act === 2 && lines.length > 5) press(who, (text) => text.delete(at, length + 1));
      else if (act === 3 && indent >= 2) press(who, (text) => text.delete(at, 2));
      else if (act === 4) press(who, (text) => text.insert(at, "  "));
      else if (act === 5 && length > indent + 4) for (let n = 0; n < 3 && press(who, (text) => text.delete(at + indent + 1, 1)); n++);
      else if (act === 6) {
        undos[who].undo();
        hearAll(all);
        settle();
      }
    }
    if (lost === undefined) continue;
    const letters = (text: string) => text.replace(/[\s,\\n]/g, "").length;
    const [before, after] = lost.split(" became ");
    taken[letters(after) < letters(before) ? "letters" : "commas"]++;
    taken.first ||= lost;
  }
  return taken;
};

/** Something done by hand in the text, `skip` characters into the first `find`: characters taken out in one go, others typed one by one. */
export type ByHand = { find: string; skip?: number; remove?: number; type?: string };

/** `act`, with the clock put forward. */
export const minutesLater = <T>(minutes: number, act: () => T): T => {
  const now = Date.now;
  Date.now = () => now() + minutes * 60_000;
  try {
    return act();
  } finally {
    Date.now = now;
  }
};

/**
 * Two people type in one place at once, at the first `spot`. `minutes` later
 * one of them begins something else by hand and leaves it half-done, everybody
 * hearing and settling after each key. What is then in the text that this
 * person didn't leave there, or isn't any more; nothing if it is as they left it.
 */
export const leaveHalfDone = <E extends object>(
  source: string,
  spot: string,
  minutes: number,
  steps: readonly ByHand[],
  open: (text: Y.Text) => E,
  editorOf: (one: Person<E>) => Settling,
) => {
  const all = openTogether(2, source, open);
  const [ada, ben] = all;
  for (const [person, words] of [[ada, "Ada "], [ben, "Ben "]] as const) person.text.insert(person.text.toString().indexOf(spot), words);
  settleAll(all, editorOf);
  const both = ada.text.toString();
  if (!both.includes("Ada ") || !both.includes("Ben ")) return `lost at once: ${both}`;
  return minutesLater(minutes, () => {
    let left = both;
    const press = (at: number, remove: number, words: string) => {
      ada.doc.transact(() => {
        ada.text.delete(at, remove);
        ada.text.insert(at, words);
      });
      left = left.slice(0, at) + words + left.slice(at + remove);
      settleAll(all, editorOf);
    };
    for (const { find, skip = 0, remove = 0, type = "" } of steps) {
      const at = left.indexOf(find) + skip;
      if (remove > 0) press(at, remove, "");
      [...type].forEach((letter, n) => press(at + n, 0, letter));
      if (ada.text.toString() !== left || ben.text.toString() !== left)
        return `${JSON.stringify(left)} became ${JSON.stringify(ada.text.toString())}`;
    }
    return "";
  });
};
