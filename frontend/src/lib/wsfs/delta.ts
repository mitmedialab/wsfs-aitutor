/**
 * The difference between two versions of a text, as Yjs-shaped operations.
 *
 * A port of `backend/wsfs/diff.py`, and deliberately the same vocabulary:
 * `retain` skips, `insert` adds, and `delete` carries the text it removed
 * rather than its length -- which is what makes a delta invertible, and
 * therefore a chain of them walkable in both directions.
 *
 * One thing the Python has to work for and this gets free. Yjs counts
 * positions in UTF-16 code units, so `diff.py` encodes to `utf-16-le` and
 * counts bytes; a JavaScript string is already UTF-16, so `length` is the
 * number Yjs wants. What this has to be careful of instead is not to cut an
 * emoji, which takes two units, in half (`commonEnds`, and `refine` below).
 *
 * Why not a prefix/suffix trim, which is shorter and was here first: because
 * one write can change several places at once. Replacing everything between
 * the first difference and the last says a one-line change to the top of a
 * file and a one-line change to the bottom are one edit spanning the whole
 * file -- which is wrong about what happened, throws away every cursor in
 * between, and gives a merge nothing to work with.
 */
import { commonEnds } from "../common-ends";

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
 * With more differences than this, finding the SHORTEST edit script costs more
 * than the edit is worth. Myers is O(ND) in the length and the number of
 * differences, so two texts with nothing in common is the case that bites --
 * and that case is a replacement, which is what this falls back to saying.
 *
 * THE DIFFERENCES ARE COUNTED, NOT THE LENGTH. Two small changes far apart are
 * cheap to find however much lies between them. A limit on the length called
 * them one replacement, from the first to the last, and the line that somebody
 * else was typing between them was cut in pieces.
 */
const MOST_DIFFERENCES = 1_000;

type Kind = "=" | "-" | "+";
type Run<T> = { kind: Kind; items: T[] };
type Allowance = { left: number };

/**
 * Myers' shortest edit script, over anything comparable by `===`.
 *
 * Used twice: once over LINES, which is what makes the result readable and
 * cheap for code, and again over the CHARACTERS of a line that was replaced,
 * so that changing a word inside a line does not read as replacing the line.
 *
 * `allowed` is how many differences may still be looked for, shared by all the
 * scripts of one delta. Past it, all of the one is replaced by all of the other.
 */
const script = <T>(from: readonly T[], to: readonly T[], allowed: Allowance): Run<T>[] => {
  const n = from.length;
  const m = to.length;
  const most = Math.min(n + m, allowed.left);
  // How far along `from` each diagonal has got; diagonal k is at k + middle.
  const middle = most + 1;
  const reached = new Int32Array(2 * middle + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= most; d += 1) {
    trace.push(reached.slice(middle - d - 1, middle + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const below = reached[middle + k - 1]!;
      const above = reached[middle + k + 1]!;
      let x = d === 0 ? 0 : k === -d || (k !== d && below < above) ? above : below + 1;
      let y = x - k;
      while (x < n && y < m && from[x] === to[y]) (x += 1), (y += 1);
      reached[middle + k] = x;
      if (x >= n && y >= m) {
        allowed.left -= d;
        return backtrack(trace, from, to, d);
      }
    }
  }
  allowed.left = 0;
  const replaced: Run<T>[] = [{ kind: "-", items: [...from] }, { kind: "+", items: [...to] }];
  return replaced.filter(({ items }) => items.length > 0);
};

/** The path back through the traces, turned into runs of one kind each. */
const backtrack = <T>(
  trace: readonly Int32Array[],
  from: readonly T[],
  to: readonly T[],
  distance: number,
): Run<T>[] => {
  /** Last first, and so are the items in each. */
  const runs: Run<T>[] = [];
  const put = (kind: Kind, item: T) => {
    const last = runs.at(-1);
    if (last?.kind === kind) last.items.push(item);
    else runs.push({ kind, items: [item] });
  };

  let x = from.length;
  let y = to.length;

  for (let d = distance; d > 0; d -= 1) {
    // The diagonals from -d - 1 to d + 1, as they were before step d.
    const before = trace[d]!;
    const k = x - y;
    const below = before[k + d]!;
    const above = before[k + d + 2]!;
    const isDown = k === -d || (k !== d && below < above);
    const startX = isDown ? above : below;
    const startY = startX - (isDown ? k + 1 : k - 1);

    while (x > startX && y > startY) (x -= 1), (y -= 1), put("=", from[x]!);
    if (x > startX) (x -= 1), put("-", from[x]!);
    else if (y > startY) (y -= 1), put("+", to[y]!);
  }
  while (x > 0) (x -= 1), (y -= 1), put("=", from[x]!);

  return runs.reverse().map(({ kind, items }) => ({ kind, items: items.reverse() }));
};

/** Splits keeping the newlines, so joining the pieces rebuilds the text. */
const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/**
 * A line replaced by another line is usually a line EDITED, so the two are
 * compared again by character. Anything else is left as it is: a line that
 * only appeared or only went has nothing to compare against.
 */
const refine = (runs: Run<string>[], allowed: Allowance): Run<string>[] => {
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
    for (const run of script([...oldText], [...newText], allowed))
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
  const { start, end } = commonEnds(before, after);

  const oldMiddle = before.slice(start, before.length - end);
  const newMiddle = after.slice(start, after.length - end);

  const allowed = { left: MOST_DIFFERENCES };
  const middle = refine(script(lines(oldMiddle), lines(newMiddle), allowed), allowed);

  const delta: Delta = [];
  if (start > 0) merge(delta, { retain: start });
  for (const run of middle) {
    const text = run.items.join("");
    if (text) merge(delta, asOperation(run.kind, text));
  }
  if (end > 0) merge(delta, { retain: end });
  return delta;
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

/** Which lines of `from` are gone, by their number, and which came before each, or after the last. What replaced some came before the first of them. */
const changesOf = (from: string[], to: string[]) => {
  const gone = new Set<number>();
  const added = new Map<number, string[]>();
  let at = 0;
  let start = 0;
  for (const { kind, items } of script(from, to, { left: MOST_DIFFERENCES })) {
    if (kind === "+") added.set(start, [...(added.get(start) ?? []), ...items]);
    else {
      if (kind === "-") items.forEach((_, n) => gone.add(at + n));
      at += items.length;
      if (kind !== "-") start = at;
    }
  }
  return { gone, added };
};

/**
 * What a text says once both have changed it that was `before`: into `now`, and into
 * `after`, neither having seen the other's. For what a program writes in a file that
 * somebody typed in since it read it.
 *
 * BY WHOLE LINES, as the backend does it for a write from outside (`merge` in
 * `backend/wsfs/merge.py`). A line that only one of them changed is as that one has it.
 * One that both did is there twice, as each has it. So whatever was typed in a line
 * stays, whole, and no line is made of two people's.
 */
export const mergeLines = (before: string, after: string, now: string): string => {
  if (now === before) return after;
  if (after === before) return now;
  const lines = before.split("\n");
  const [theirs, own] = [now, after].map((text) => changesOf(lines, text.split("\n"))) as [ReturnType<typeof changesOf>, ReturnType<typeof changesOf>];
  const merged: string[] = [];
  for (let at = 0; at <= lines.length; at += 1) {
    const [typed = [], written = []] = [theirs.added.get(at), own.added.get(at)];
    merged.push(...typed);
    if (typed.length !== written.length || typed.join("\n") !== written.join("\n")) merged.push(...written);
    if (at < lines.length && !theirs.gone.has(at) && !own.gone.has(at)) merged.push(lines[at]!);
  }
  return merged.join("\n");
};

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
import type { bigRewrite, mergeAtRandom, roundTrips, twoPlacesFarApart } from "./delta.harness";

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
      /** an emoji is changed whole: these two share their first half, and the next two their last */
      [args: [before: "x = 😀", after: "x = 😁"], expected: [{ retain: 4 }, { delete: "😀" }, { insert: "😁" }]],
      [args: [before: "😀!", after: "🨀!"], expected: [{ delete: "😀" }, { insert: "🨀" }, { retain: 1 }]],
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
   * However long the file is between them. Said as one replacement, that
   * would take out and put back what somebody else is typing there.
   */
  export type FarApart = Table<
    typeof twoPlacesFarApart,
    [
      [args: [length: 20], expected: { isRight: true; changed: 10 }],
      [args: [length: 400], expected: { isRight: true; changed: 10 }],
      [args: [length: 20000], expected: { isRight: true; changed: 10 }],
    ]
  >;

  /**
   * Past `MOST_DIFFERENCES` the shortest script costs more than it is worth, and
   * two long texts with nothing in common are said as a replacement.
   */
  export type Replacement = Expect<
    Invoke<typeof bigRewrite, []>,
    "=",
    [{ delete: 3000 }, { insert: 3000 }]
  >;
}

declare namespace applyDelta {
  /**
   * The delta between any two texts takes one to the other -- lines, words,
   * emoji (UTF-16, as Yjs counts) and empties.
   */
  export type RoundTrips = Expect<
    Invoke<typeof roundTrips, []>,
    "=",
    true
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

declare namespace mergeLines {
  export type Cases = Table<
    typeof mergeLines,
    [
      /** only one of them changed anything */
      [args: [before: "a\n", after: "a\nrow\n", now: "a\n"], expected: "a\nrow\n"],
      [args: [before: "a\n", after: "a\n", now: "a\ntyped\n"], expected: "a\ntyped\n"],
      /** both added at one place: what was typed goes first */
      [args: [before: "a\n", after: "a\nrow\n", now: "a\ntyped\n"], expected: "a\ntyped\nrow\n"],
      [args: [before: "a", after: "a\nrow", now: "a\ntyped"], expected: "a\ntyped\nrow"],
      [args: [before: "", after: "row\n", now: "typed"], expected: "typed\nrow"],
      /** the same is there once */
      [args: [before: "a\n", after: "a\nrow\n", now: "a\nrow\n"], expected: "a\nrow\n"],
      /** a line of nothing is a line */
      [args: [before: "a\nb", after: "a\n\nb", now: "A\nb"], expected: "A\n\nb"],
      /** another line each */
      [args: [before: "a\nb\nc\n", after: "A\nb\nc\n", now: "a\nb\nC\n"], expected: "A\nb\nC\n"],
      [args: [before: "a\nb\n", after: "a\nB\n", now: "a\nb\nc\n"], expected: "a\nB\nc\n"],
      /** one line both: as each has it, also where one of them took it out */
      [args: [before: "a\npass\n", after: "a\nreturn\n", now: "a\nassert\n"], expected: "a\nassert\nreturn\n"],
      [args: [before: "a\npass\nb\n", after: "over\n", now: "a\nassert\nb\n"], expected: "over\nassert\n"],
      [args: [before: "a\nb\n", after: "a\nB\n", now: "a\n"], expected: "a\nB\n"],
    ]
  >;

  /** Whatever two people make of a text: every line that somebody typed is there, whole, and every line the program wrote. */
  export type LosesNothing = Expect<Invoke<typeof mergeAtRandom, []>, "=", { lost: [] }>;
}
