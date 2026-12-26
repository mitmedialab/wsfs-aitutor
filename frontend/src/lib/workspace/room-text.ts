/**
 * A room's shared text made to say something: changing as little as
 * possible (`become`), two people's changes to one text merged as Yjs merges
 * them (`merge`), and what a person typed before their editor was bound
 * carried into the room (`carryIn`, which `open-file.svelte.ts` calls).
 *
 * All of them end lines with a line feed, whatever the texts they are given do:
 * see `line-ends.ts`.
 */
import * as Y from "yjs";

import { commonEnds } from "../common-ends";
import { lineFeeds, useLineFeeds } from "../line-ends";
import { deltaBetween, deltaByLine, editsFor, type Edit } from "../wsfs";

/** The name a room's text has in its document. */
export const CONTENT = "content";

/**
 * Make a shared text say `next`, changing as little as possible.
 *
 * Never a replacement. The positions a CRDT hands out are what let two people
 * type in one paragraph at once, and clearing the text throws every one of
 * them away -- so a "replace" between two clients is how one of them silently
 * undoes the other.
 *
 * A `next` that says the same with other line ends is no change. Answers
 * whether there was one.
 */
export const become = (text: Y.Text, next: string): boolean => {
  const wanted = lineFeeds(next);
  if (lineFeeds(text.toString()) === wanted) return false;
  useLineFeeds(text);
  edit(text, editsFor(deltaBetween(text.toString(), wanted)));
  return true;
};

const edit = (text: Y.Text, edits: Edit[]) => {
  if (edits.length === 0) return;
  (text.doc as Y.Doc).transact(() => {
    for (const one of edits) {
      if (!("insert" in one)) text.delete(one.at, one.remove);
      else if (one.insert !== "") text.insert(one.at, one.insert);
    }
  });
};

/** How much of a text has to be the same, to be called the same typing and not two people's. */
const SAME_TYPING = 8;

/** One change to a text: where in it, what it takes out, and what it puts there. */
type Replaced = { at: number; removed: string; added: string };

/** What takes `before` to `after`, in whole lines. */
const findReplaced = (before: string, after: string): Replaced[] => {
  const all: Replaced[] = [];
  let at = 0;
  for (const operation of deltaByLine(before, after)) {
    if ("retain" in operation) {
      at += operation.retain;
      continue;
    }
    const [removed, added] = "delete" in operation ? [operation.delete, ""] : ["", operation.insert];
    const last = all.at(-1);
    if (last !== undefined && last.at + last.removed.length === at) {
      last.removed += removed;
      last.added += added;
    } else all.push({ at, removed, added });
    at += removed.length;
  }
  return all;
};

/**
 * What makes a text on screen say `next`, a change at a time, each one made
 * when those before it have been: lined up by whole lines, and by letters only
 * within what changed.
 *
 * BY LETTERS ALONE A LINE IS TAKEN FOR ANOTHER THAT BEGINS AS IT DOES. Lines
 * that arrive above the one somebody is typing then go in after its first
 * letters, with the caret among them, and what is typed next is in two places.
 */
export const editsInPlace = (before: string, next: string): Edit[] =>
  findReplaced(before, next)
    .reverse()
    .flatMap(({ at, removed, added }) =>
      editsFor(deltaBetween(removed, added)).map((one) => ({ ...one, at: at + one.at })),
    );

/**
 * Where a caret at `caret` is once `edits` have been made, beside the same
 * letters. Whole lines put in right where it is go above it: it is at the
 * beginning of a line, which is its own.
 */
export const caretAfter = (edits: Edit[], caret: number): number => {
  let [now, endOfRemoved] = [caret, -1];
  for (const one of edits) {
    if ("insert" in one) {
      const isAbove = one.at < now || (one.at === now && (one.insert.endsWith("\n") || one.at === endOfRemoved));
      if (isAbove) now += one.insert.length;
      endOfRemoved = -1;
      continue;
    }
    const isPast = now > one.at && now >= one.at + one.remove;
    if (now > one.at) now = Math.max(one.at, now - one.remove);
    endOfRemoved = isPast ? one.at : -1;
  }
  return now;
};

const isOneLine = (text: string) => text !== "" && text.indexOf("\n") === text.length - 1;

const trimBreaks = (text: string) => text.replace(/^\n+|\n+$/g, "");

/** Whether nothing but blank lines is left between two changes to `base`, once `others` are made. */
const isSamePlace = (base: string, one: Replaced, other: Replaced, others: Replaced[]): boolean => {
  const [first, second] = one.at < other.at ? [one, other] : [other, one];
  let from = first.at + first.removed.length;
  for (const { at, removed } of others) {
    if (at + removed.length <= from || at >= second.at) continue;
    if (base.slice(from, at).trim() !== "") return false;
    from = at + removed.length;
  }
  return base.slice(from, second.at).trim() === "";
};

/** Whether two edits of one line are to different parts of it. */
const areApart = (line: string, one: string, other: string): boolean => {
  const findSpan = (edited: string) => {
    const { start, end } = commonEnds(line, edited);
    return { start, end: line.length - end };
  };
  const [a, b] = [findSpan(one), findSpan(other)];
  return a.end < b.start || b.end < a.start;
};

const findTwin = (mine: Replaced, others: Replaced[]) =>
  others.find((other) => other.at === mine.at && other.removed === mine.removed);

/**
 * Whether `others` put there what `mine` does: WHAT BOTH PUT THERE IS PUT THERE
 * ONCE, by the one who has more, or by `isFirst`. One person's typing comes by
 * two ways: saved as their page went, say, and put back by the next page from
 * the note it left. Merged as two people's, it is there twice.
 */
const isSaid = (base: string, mine: Replaced, others: Replaced[], isFirst: boolean): boolean => {
  const typed = trimBreaks(mine.added);
  return others.some((other) => {
    const theirs = trimBreaks(other.added);
    if (theirs === typed && isFirst) return false;
    // Shorter, it may be two people's, unless they changed the same into the same.
    if (typed.trim().length < SAME_TYPING) return other === findTwin(mine, others) && other.added === mine.added;
    return `\n${theirs}`.includes(`\n${typed}`) && isSamePlace(base, mine, other, others);
  });
};

/**
 * One change to `base` out of `all` that a person made, beside `others`, which
 * another made to it.
 *
 * Whole lines, so that none is left in pieces; but the characters, where both
 * edited different parts of the one line, so that both edits are in it. Not
 * where one's line is the other's typed further: that one is taken whole, and
 * takes out the characters that the rest would be typed between.
 */
const toEdits = (base: string, mine: Replaced, all: Replaced[], others: Replaced[], isFirst: boolean): Edit[] => {
  const { at, removed, added } = mine;
  if (isSaid(base, mine, others, isFirst)) return [{ at, remove: removed.length }];
  const twin = findTwin(mine, others);
  const areBothInOneLine =
    twin !== undefined &&
    [removed, added, twin.added].every(isOneLine) &&
    areApart(removed, added, twin.added) &&
    !isSaid(base, twin, all, !isFirst);
  if (areBothInOneLine) return editsFor(deltaBetween(removed, added)).map((edit) => ({ ...edit, at: at + edit.at }));
  return [{ at, remove: removed.length }, { at, insert: added }];
};

/**
 * Two texts made from `base` without either seeing the other, as one: each
 * change where it was made, as Yjs merges two people typing at once.
 *
 * Done in two scratch documents that both begin as `base`, because the
 * changes are known only as texts: the difference from `base` to each is
 * what each person did. The last line of each text is given a break
 * meanwhile, so that it is a line like the others.
 *
 * BY LINES THAT END ALIKE. A page can have a file as Windows wrote it and the
 * room the same file with line feeds: compared as they are, every line of it
 * was changed by somebody.
 */
export const merge = (...texts: [base: string, ours: string, theirs: string]): string => {
  const [base, ours, theirs] = texts.map(lineFeeds);
  const baseDoc = new Y.Doc();
  const began = `${base}\n`;
  baseDoc.getText(CONTENT).insert(0, began);
  const start = Y.encodeStateAsUpdate(baseDoc);
  const [mine, others] = [findReplaced(began, `${ours}\n`), findReplaced(began, `${theirs}\n`)];
  const createDoc = (changes: Replaced[], beside: Replaced[], isFirst: boolean) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, start);
    // Last first, so that what is still to change stays where it was.
    for (const one of [...changes].reverse()) edit(doc.getText(CONTENT), toEdits(began, one, changes, beside, isFirst));
    return doc;
  };
  const [ourDoc, theirDoc] = [createDoc(mine, others, false), createDoc(others, mine, true)];
  Y.applyUpdate(ourDoc, Y.encodeStateAsUpdate(theirDoc, Y.encodeStateVector(ourDoc)));
  const out = ourDoc.getText(CONTENT).toString().slice(0, -1);
  for (const doc of [baseDoc, ourDoc, theirDoc]) doc.destroy();
  return out;
};

/**
 * Put what a person typed into an editor that opened on `base`, before the
 * editor was bound to `text`, into `text`.
 *
 * NOTHING TYPED IS DROPPED. When the room still says `base`, the person's
 * typing is the whole difference and goes in as it is. When the room has
 * moved on -- somebody typed while this editor was opening, or the room holds
 * work from a session that closed before a store landed -- both are kept,
 * merged as if the editor had been in the room all along. Making the room
 * say `ours` would delete the others' text; leaving it as it is drops the
 * person's, in front of them, the moment the binding makes the editor say
 * what the room does.
 *
 * NOTHING TYPED IS ADDED TWICE: a room that already says `ours` is left
 * alone.
 */
export const carryIn = (text: Y.Text, ...texts: [base: string, ours: string]) => {
  const [base, ours, theirs] = [...texts, text.toString()].map(lineFeeds);
  if (ours === base || theirs === ours) return;
  become(text, theirs === base ? ours : merge(base, ours, theirs));
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `room-text.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { carryFromWindows, carryInWhileSomebodyTypes, carryIntoRoom, makeItSay, mergeALongFile, typeOnAsTheRoomOpens, typeOverTheSameWords } from "./room-text.harness";

declare namespace become {
  /**
   * What a program writes goes into a room with line feeds, whatever the room
   * had, and changes only what differs. The same text with other line ends is
   * no change at all.
   */
  export type LineEnds = Table<
    typeof makeItSay,
    [
      [args: [before: "x,y\n1,2\n", next: "x,y\r\n1,2\r\n3,4\r\n"], expected: { isChanged: true; says: "x,y\n1,2\n3,4\n"; put: "3,4\n"; took: 0 }],
      [args: [before: "x,y\n1,2\n", next: "x,y\r\n1,2\r\n"], expected: { isChanged: false; says: "x,y\n1,2\n"; put: ""; took: 0 }],
      [args: [before: "x,y\r\n1,2\r\n", next: "x,y\r\n1,2\r\n3,4\r\n"], expected: { isChanged: true; says: "x,y\n1,2\n3,4\n"; put: "3,4\n"; took: 2 }],
      [args: [before: "x,y\r\n1,2\r\n", next: "x,y\n1,2\n"], expected: { isChanged: false; says: "x,y\r\n1,2\r\n"; put: ""; took: 0 }],
    ]
  >;
}

declare namespace CarryIn {
  /**
   * Typing done in an editor before it was bound to its room reaches the
   * room, whatever reached the room meanwhile, and only once.
   */
  export type CarriedTyping = Table<
    typeof carryIntoRoom,
    [
      /** the room still says what the editor opened on: the typing goes in as it is */
      [args: [base: "a = 1\n", ours: "a = 12\n", theirs: "a = 1\n"], expected: "a = 12\n"],
      /** somebody added a line above while it opened: both are kept */
      [
        args: [base: "a = 1\nb = 2\n", ours: "a = 1\nb = 2\nc = 3\n", theirs: "# sums\na = 1\nb = 2\n"],
        expected: "# sums\na = 1\nb = 2\nc = 3\n",
      ],
      /** somebody took a line out while it opened, and the person changed another: both changes stand */
      [args: [base: "a = 1\nb = 2\n", ours: "a = 1\nb = 20\n", theirs: "b = 2\n"], expected: "b = 20\n"],
      /** the room already says what was typed: it is not added twice */
      [args: [base: "a = 1\n", ours: "a = 12\n", theirs: "a = 12\n"], expected: "a = 12\n"],
      /** the room has what was typed, and somebody's line above it besides: still not added twice */
      [
        args: [base: "a = 1\n", ours: "a = 1\nprint(a)\n", theirs: "# sums\na = 1\nprint(a)\n"],
        expected: "# sums\na = 1\nprint(a)\n",
      ],
      /** it has the beginning of what was typed, saved a moment earlier: the rest goes in */
      [
        args: [base: "a = 1\n", ours: "a = 1\nprint(a)\nprint(b)\n", theirs: "# sums\na = 1\nprint(a)\n"],
        expected: "# sums\na = 1\nprint(a)\nprint(b)\n",
      ],
      /** somebody's page took out the line it stood after, and it is followed by a blank one: still the same */
      [
        args: [base: "a = 1\nb = 2", ours: "a = 1\nb = 2\nprint(a)\n", theirs: "# sums\na = 1\n\nprint(a)\n"],
        expected: "# sums\na = 1\n\nprint(a)\n",
      ],
      /** its lines end as Windows ends them, but for the last, which had no end: still the same, with line feeds */
      [
        args: [base: "a = 1", ours: "a = 1\r\nprint(a)\r\nprint(b)", theirs: "a = 1\r\nprint(a)"],
        expected: "a = 1\nprint(a)\nprint(b)",
      ],
      /** the same line typed in two places is two lines */
      [
        args: [base: "a = 1\nb = 2\n", ours: "a = 1\nprint(a)\nb = 2\n", theirs: "a = 1\nb = 2\nprint(a)\n"],
        expected: "a = 1\nprint(a)\nb = 2\nprint(a)\n",
      ],
      /** both edited one line: both edits are in it */
      [args: [base: "f(1, 2)\n", ours: "f(10, 2)\n", theirs: "f(1, 2, 3)\n"], expected: "f(10, 2, 3)\n"],
      /** one is the other typed a little further, saved a moment earlier: it is there whole, and once */
      [
        args: [base: "# TODO\n", ours: "# TODO: explain why\n", theirs: "# TODO: explain\n"],
        expected: "# TODO: explain why\n",
      ],
      [args: [base: "total = 0\n", ours: "total = 10\n", theirs: "total = 10 + x\n"], expected: "total = 10 + x\n"],
      /** the person edited a line that somebody took out: it stays, whole */
      [args: [base: "x\nprint(1)\ny\n", ours: "x\nprint(2)\ny\n", theirs: "x\ny\n"], expected: "x\nprint(2)\ny\n"],
      /** nothing was typed: the room is left as it is */
      [args: [base: "a = 1\n", ours: "a = 1\n", theirs: "a = 1\nb = 2\n"], expected: "a = 1\nb = 2\n"],
    ]
  >;

  /**
   * A file from Windows whose room has line feeds, as it does once somebody
   * typed in it, and this page still has the file as it was. A line edited or
   * added before the room opened is the only change, forty times out of forty:
   * which side goes first is by Yjs's random client ids. The line went to the
   * top of the file, with the old one still in its place.
   */
  export type FromWindows = Table<
    typeof carryFromWindows,
    [
      [args: [ours: "a = 1\r\nb = 20\r\nc = 3\r\n"], expected: ["a = 1\nb = 20\nc = 3\n"]],
      [args: [ours: "a = 1\r\nb = 2\r\nc = 3\r\nd = 4\r\n"], expected: ["a = 1\nb = 2\nc = 3\nd = 4\n"]],
      [args: [ours: "a = 1\r\nb = 2\r\nc = 3\r\n"], expected: ["a = 1\nb = 2\nc = 3\n"]],
    ]
  >;

  /** What is carried in leaves alone the line that somebody is typing in the middle of the file. */
  export type WhileSomebodyTypes = Expect<
    Invoke<typeof carryInWhileSomebodyTypes, []>,
    "=",
    { theirs: ["their line"]; first: "# at the top"; last: "# at the end" }
  >;

  /**
   * The room opens in the middle of a word (`|`), with lines in it that this
   * editor had not got, and the person types on: `…` is what they type. The
   * line is in one piece, wherever the others are, and however they begin.
   */
  export type TypedThrough = Table<
    typeof typeOnAsTheRoomOpens,
    [
      [args: [base: "# b\nend\n", ours: "# b\n# bx|\nend\n", theirs: "# b\n# bx01 count\n# bx02\nend\n"], expected: ["# b / # bx01 count / # bx02 / # bx… / end"]],
      [args: [base: "# b\n", ours: "# b\n# bx|\n", theirs: "# a\n# b\n"], expected: ["# a / # b / # bx…"]],
      /** just after Enter: the new line is still empty */
      [args: [base: "# b\nend\n", ours: "# b\n|\nend\n", theirs: "# b\n# bx01 count\nend\n"], expected: ["# b / # bx01 count / end / …"]],
      /** at the end of a file whose last line has no break */
      [args: [base: "# b", ours: "# b\n# bx|", theirs: "# b\n# bx01 count"], expected: ["# b / # bx01 count / # bx…"]],
      /** the other edit is in the very same line */
      [args: [base: "f(1, 2)\n", ours: "f(10|, 2)\n", theirs: "f(1, 2, 3)\n"], expected: ["f(10…, 2, 3)"]],
      /** nothing is typed yet, in a line that somebody changed */
      [args: [base: "one two\n", ours: "one two|\n", theirs: "1 two\n"], expected: ["1 two…"]],
      [args: [base: "one two\n", ours: "one two|\n", theirs: "one 2\n"], expected: ["one 2…"]],
    ]
  >;

  /** Two people typed over the same words: each has a line, whichever is first, and neither is in pieces. */
  export type SameWords = Expect<
    Invoke<typeof typeOverTheSameWords, []>,
    "=",
    ["", "    print(x)", "    return x + 1", "f()"]
  >;

  /** A line stays in one piece, however long the file and however much of it changed. */
  export type LongFile = Expect<Invoke<typeof mergeALongFile, []>, "=", { missing: 0; twice: 0; nobodys: 0 }>;
}
