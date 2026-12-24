/**
 * The difference between two versions of a text, as Yjs-shaped operations.
 *
 * A port of `release/backend/diff.py`, and deliberately the same vocabulary:
 * `retain` skips, `insert` adds, and `delete` carries the text it removed
 * rather than its length -- which is what makes a delta invertible, and
 * therefore a chain of them walkable in both directions.
 *
 * One thing the Python has to work for and this gets free. Yjs counts
 * positions in UTF-16 code units, so `diff.py` encodes to `utf-16-le` and
 * counts bytes; a JavaScript string is already UTF-16, so `length` is the
 * number Yjs wants. The two agree until the first emoji, and there the Python
 * has to be careful and this does not.
 *
 * Why not a prefix/suffix trim, which is shorter and was here first: because
 * one write can change several places at once. Replacing everything between
 * the first difference and the last says a one-line change to the top of a
 * file and a one-line change to the bottom are one edit spanning the whole
 * file -- which is wrong about what happened, throws away every cursor in
 * between, and gives a merge nothing to work with.
 */

/** Skip this many UTF-16 code units of the base, unchanged. */
export type Retain = { retain: number };
/** Add this text here. */
export type Insert = { insert: string };
/** The removed text, not its length -- see the note about inverting above. */
export type Remove = { delete: string };

export type Operation = Retain | Insert | Remove;
/**
 * The operations that take one text to another, in order from the start.
 * Base past the last operation is kept. Made by {@link deltaBetween}.
 */
export type Delta = Operation[];

/**
 * Beyond this, finding the SHORTEST edit script costs more than the edit is
 * worth. Myers is O(ND) in the length and the number of differences, so two
 * texts with nothing in common is the case that bites -- and that case is a
 * replacement, which is what this falls back to saying.
 */
const MAX_DIFF_LENGTH = 4_000;

type Kind = "=" | "-" | "+";
type Run<T> = { kind: Kind; items: T[] };

/**
 * Myers' shortest edit script, over anything comparable by `===`.
 *
 * Used twice: once over LINES, which is what makes the result readable and
 * cheap for code, and again over the CHARACTERS of a line that was replaced,
 * so that changing a word inside a line does not read as replacing the line.
 */
const script = <T>(from: readonly T[], to: readonly T[]): Run<T>[] => {
  const n = from.length;
  const m = to.length;
  const trace: Map<number, number>[] = [];
  let v = new Map<number, number>([[1, 0]]);

  for (let d = 0; d <= n + m; d += 1) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const below = v.get(k - 1) ?? 0;
      const above = v.get(k + 1) ?? 0;
      let x = k === -d || (k !== d && below < above) ? above : below + 1;
      let y = x - k;
      while (x < n && y < m && from[x] === to[y]) (x += 1), (y += 1);
      v.set(k, x);
      if (x >= n && y >= m) return backtrack(trace, from, to, d);
    }
    v = new Map(v);
  }
  /* c8 ignore next */
  throw new Error("no edit script exists, which cannot happen");
};

/** The path back through the traces, turned into runs of one kind each. */
const backtrack = <T>(
  trace: readonly Map<number, number>[],
  from: readonly T[],
  to: readonly T[],
  distance: number,
): Run<T>[] => {
  const runs: Run<T>[] = [];
  const put = (kind: Kind, item: T) => {
    const last = runs[0];
    if (last?.kind === kind) last.items.unshift(item);
    else runs.unshift({ kind, items: [item] });
  };

  let x = from.length;
  let y = to.length;

  for (let d = distance; d > 0; d -= 1) {
    const v = trace[d]!;
    const k = x - y;
    const below = v.get(k - 1) ?? 0;
    const above = v.get(k + 1) ?? 0;
    const previous = k === -d || (k !== d && below < above) ? k + 1 : k - 1;
    const startX = v.get(previous) ?? 0;
    const startY = startX - previous;

    while (x > startX && y > startY) (x -= 1), (y -= 1), put("=", from[x]!);
    if (x > startX) (x -= 1), put("-", from[x]!);
    else if (y > startY) (y -= 1), put("+", to[y]!);
  }
  while (x > 0) (x -= 1), (y -= 1), put("=", from[x]!);

  return runs;
};

/** Splits keeping the newlines, so joining the pieces rebuilds the text. */
const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/**
 * A line replaced by another line is usually a line EDITED, so the two are
 * compared again by character. Anything else is left as it is: a line that
 * only appeared or only went has nothing to compare against.
 */
const refine = (runs: Run<string>[]): Run<string>[] => {
  const out: Run<string>[] = [];
  for (let at = 0; at < runs.length; at += 1) {
    const removal = runs[at]!;
    const addition = runs[at + 1];
    if (removal.kind !== "-" || addition?.kind !== "+") {
      out.push(removal);
      continue;
    }
    const oldText = removal.items.join("");
    const newText = addition.items.join("");
    for (const run of script([...oldText], [...newText]))
      out.push({ kind: run.kind, items: [run.items.join("")] });
    at += 1;
  }
  return out;
};

const asOperation = (kind: Kind, text: string): Operation =>
  kind === "=" ? { retain: text.length } : kind === "-" ? { delete: text } : { insert: text };

/** Runs of the same operation are one operation. */
const merge = (delta: Delta, operation: Operation): Delta => {
  const last = delta[delta.length - 1];
  if (last !== undefined && "retain" in last && "retain" in operation)
    last.retain += operation.retain;
  else if (last !== undefined && "insert" in last && "insert" in operation)
    last.insert += operation.insert;
  else if (last !== undefined && "delete" in last && "delete" in operation)
    last.delete += operation.delete;
  else delta.push(operation);
  return delta;
};

/** The delta taking `before` to `after`. */
export const deltaBetween = (before: string, after: string): Delta => {
  if (before === after) return [];

  // Trimmed first, so the expensive part only sees what actually differs --
  // and typing at the end of a file leaves it almost nothing to look at.
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before[start] === after[start]) start += 1;
  let end = 0;
  while (
    end < shortest - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end += 1;

  const oldMiddle = before.slice(start, before.length - end);
  const newMiddle = after.slice(start, after.length - end);

  const middle: Run<string>[] =
    oldMiddle.length + newMiddle.length > MAX_DIFF_LENGTH
      ? [
          ...(oldMiddle ? [{ kind: "-" as const, items: [oldMiddle] }] : []),
          ...(newMiddle ? [{ kind: "+" as const, items: [newMiddle] }] : []),
        ]
      : refine(script(lines(oldMiddle), lines(newMiddle)));

  const delta: Delta = [];
  if (start > 0) merge(delta, { retain: start });
  for (const run of middle) {
    const text = run.items.join("");
    if (text) merge(delta, asOperation(run.kind, text));
  }
  if (end > 0) merge(delta, { retain: end });
  return delta;
};

/** Past this many lines the shortest script costs too much, as `MAX_DIFF_LENGTH` says of characters. */
const MAX_DIFF_LINES = 1_000;

/**
 * The delta taking `before` to `after` in whole lines, none looked inside:
 * for a text that somebody else changed as well (`merge` in `room-text.ts`).
 *
 * `deltaBetween` compares the characters of what was replaced, and says of a
 * long one that all of it was, from the first character that differs. What
 * another person typed then lands in the middle of a line.
 */
export const deltaByLine = (before: string, after: string): Delta => {
  const [from, to] = [lines(before), lines(after)];
  let start = 0;
  const shortest = Math.min(from.length, to.length);
  while (start < shortest && from[start] === to[start]) start += 1;
  let end = 0;
  while (end < shortest - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end += 1;
  const [removed, added] = [from.slice(start, from.length - end), to.slice(start, to.length - end)];
  const isLong = removed.length + added.length > MAX_DIFF_LINES;
  const runs: Run<string>[] = [
    { kind: "=", items: from.slice(0, start) },
    ...(isLong ? [{ kind: "-" as const, items: removed }, { kind: "+" as const, items: added }] : script(removed, added)),
    { kind: "=", items: from.slice(from.length - end) },
  ];
  return runs
    .filter(({ items }) => items.length > 0)
    .reduce<Delta>((delta, { kind, items }) => merge(delta, asOperation(kind, items.join(""))), []);
};

/** `base` with `delta` applied. Base the delta does not reach is kept. */
export const applyDelta = (base: string, delta: Delta): string => {
  let at = 0;
  let out = "";
  for (const operation of delta) {
    if ("retain" in operation) {
      out += base.slice(at, at + operation.retain);
      at += operation.retain;
    } else if ("insert" in operation) {
      out += operation.insert;
    } else {
      const actual = base.slice(at, at + operation.delete.length);
      if (actual !== operation.delete)
        throw new Error(`delete mismatch: expected ${operation.delete}, found ${actual}`);
      at += operation.delete.length;
    }
  }
  return out + base.slice(at);
};

/** The delta undoing `delta` -- inserts become deletes, and the other way. */
export const invertDelta = (delta: Delta): Delta =>
  delta.map((operation) =>
    "retain" in operation
      ? { retain: operation.retain }
      : "insert" in operation
        ? { delete: operation.insert }
        : { insert: operation.delete },
  );

/** What a Y.Text needs doing to it, in the order it has to be done. */
export type Edit =
  | { at: number; insert: string }
  | { at: number; remove: number };

/**
 * The same delta as positions in the text it applies to.
 *
 * Walked front to back, and a delete does not advance the cursor because the
 * text after it has just moved back to where the cursor already is.
 */
export const editsFor = (delta: Delta): Edit[] => {
  const edits: Edit[] = [];
  let at = 0;
  for (const operation of delta) {
    if ("retain" in operation) at += operation.retain;
    else if ("insert" in operation) {
      edits.push({ at, insert: operation.insert });
      at += operation.insert.length;
    } else edits.push({ at, remove: operation.delete.length });
  }
  return edits;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type {
  Expect,
  Invoke,
  Table,
  Throws,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { bigRewrite, roundTrips, roundTripsByLine } from "./delta.harness";

declare namespace deltaBetween {
  export type Cases = Table<
    typeof deltaBetween,
    [
      /** nothing changed is no operations, not a retain of everything */
      [args: [before: "abc", after: "abc"], expected: []],
      /** typing at the end: the untouched prefix is one retain */
      [args: [before: "hello", after: "hello world"], expected: [{ retain: 5 }, { insert: " world" }]],
      /** a delete carries the text it removed, which is what makes it invertible */
      [args: [before: "hello world", after: "hello"], expected: [{ retain: 5 }, { delete: " world" }]],
      /** a word changed inside a line reads as that word, not the line */
      [args: [before: "print(1)\n", after: "print(2)\n"], expected: [{ retain: 6 }, { delete: "1" }, { insert: "2" }, { retain: 2 }]],
      [args: [before: "", after: "new"], expected: [{ insert: "new" }]],
      /**
       * TWO PLACES AT ONCE are two edits, with the untouched middle retained.
       * The old prefix/suffix trim replaced everything between the first and
       * last difference -- one edit spanning the file, every cursor between
       * them thrown away.
       */
      [
        args: [before: "top\nmiddle\nbottom\n", after: "TOP\nmiddle\nBOTTOM\n"],
        expected: [
          { delete: "top" },
          { insert: "TOP" },
          { retain: 8 },
          { delete: "bottom" },
          { insert: "BOTTOM" },
          { retain: 1 },
        ],
      ],
    ]
  >;

  /**
   * Past `MAX_DIFF_LENGTH` the shortest script costs more than it is worth, and
   * two long texts with nothing in common are said as a replacement.
   */
  export type Replacement = Expect<
    Invoke<typeof bigRewrite, []>,
    "=",
    [{ delete: 3000 }, { insert: 3000 }]
  >;
}

declare namespace deltaByLine {
  export type Cases = Table<
    typeof deltaByLine,
    [
      [args: [before: "a\nb\n", after: "a\nb\nc\n"], expected: [{ retain: 4 }, { insert: "c\n" }]],
      /** a line edited is the line replaced */
      [
        args: [before: "a\nprint(1)\nb\n", after: "a\nprint(2)\nb\n"],
        expected: [{ retain: 2 }, { delete: "print(1)\n" }, { insert: "print(2)\n" }, { retain: 2 }],
      ],
    ]
  >;

  export type RoundTrips = Expect<Invoke<typeof roundTripsByLine, []>, "=", true>;
}

declare namespace applyDelta {
  /**
   * The delta between any two texts takes one to the other, and its inverse
   * takes it back -- lines, words, emoji (UTF-16, as Yjs counts) and empties.
   */
  export type RoundTrips = Expect<
    Invoke<typeof roundTrips, []>,
    "=",
    { forward: true; back: true }
  >;

  /** base the delta does not reach is kept */
  export type KeepsTheRest = Expect<
    Invoke<typeof applyDelta, [base: "hello world", delta: [{ retain: 2 }, { insert: "y" }]]>,
    "=",
    "heyllo world"
  >;

  /** a delete that does not match what is there is refused, not applied blind */
  export type Mismatch = Throws<
    Invoke<typeof applyDelta, [base: "hello", delta: [{ delete: "jello" }]]>,
    "delete mismatch"
  >;
}

declare namespace invertDelta {
  export type Inverts = Expect<
    Invoke<typeof invertDelta, [delta: [{ retain: 2 }, { insert: "ab" }, { delete: "cd" }]]>,
    "=",
    [{ retain: 2 }, { delete: "ab" }, { insert: "cd" }]
  >;
}

declare namespace editsFor {
  /**
   * Positions in the text as it is being edited: a delete does not advance
   * the cursor, because what follows it has just moved back to where it is.
   */
  export type Positions = Expect<
    Invoke<
      typeof editsFor,
      [delta: [{ delete: "top" }, { insert: "TOP" }, { retain: 8 }, { delete: "bottom" }, { insert: "BOTTOM" }, { retain: 1 }]]
    >,
    "=",
    [
      { at: 0; remove: 3 },
      { at: 0; insert: "TOP" },
      { at: 11; remove: 6 },
      { at: 11; insert: "BOTTOM" },
    ]
  >;
}
