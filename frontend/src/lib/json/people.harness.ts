/**
 * Several people with one document open, for the tests of every format: each
 * with a copy of their own, hearing the others when a test says, and
 * settling when it says. What they DO, and what is counted at the end, is
 * each format's own (`editors/<format>/format.harness.ts`).
 */
import * as Y from "yjs";
import type { Ledger } from "./ledger.harness";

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

/** What settles a person's copy: a `JsonDocument`, a `NotebookText`. */
type Settling = { flush(): unknown; repair(): unknown };

/** Everybody hears everybody and settles, until nothing more happens. */
export const settleAll = <P extends Copy>(all: P[], editorOf: (one: P) => Settling, ledger?: Ledger) => {
  let hasRepaired = false;
  const settle = () => {
    if (ledger) ledger.cause = "settle";
    for (const one of all) editorOf(one).flush();
  };
  for (let round = 0; round < 8; round++) {
    hearAll(all);
    const before = textsOf(all);
    settle();
    if (textsOf(all) !== before) continue;
    // Quiet: what the last resort waits for, once.
    if (hasRepaired) return;
    hasRepaired = true;
    if (ledger) ledger.cause = "repair";
    for (const one of all) editorOf(one).repair();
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
