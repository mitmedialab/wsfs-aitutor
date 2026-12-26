/**
 * Which block of a file drawn again is which block of it as it was, so that
 * only what changed is drawn again: a page keeps its place, its selection and
 * its open `<details>` through somebody's typing.
 */
import type { Block } from "./render";

/** A block, and the name it keeps from one drawing to the next. */
export type Kept = Block & { key: number };

let named = 0;

/** Where in `places` the most of them are that go up, one after another. */
const rising = (places: readonly (number | undefined)[]): Set<number> => {
  /** Of the ways up of each length, where the one that has got least far ends. */
  const ends: number[] = [];
  const last: (number | undefined)[] = [];
  places.forEach((place, at) => {
    if (place === undefined) return;
    let [low, high] = [0, ends.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (places[ends[middle]!]! < place) low = middle + 1;
      else high = middle;
    }
    last[at] = ends[low - 1];
    ends[low] = at;
  });
  const found = new Set<number>();
  for (let at = ends.at(-1); at !== undefined; at = last[at]) found.add(at);
  return found;
};

/** For each of `next`, which of `before` says the same, so that they are in the same order. */
const alike = (before: readonly Block[], next: readonly Block[]): (number | undefined)[] => {
  const places = new Map<string, number[]>();
  before.forEach(({ html }, at) => void (places.get(html)?.push(at) ?? places.set(html, [at])));
  for (const all of places.values()) all.reverse();
  const found = next.map(({ html }) => places.get(html)?.pop());
  const kept = rising(found);
  return found.map((place, at) => (kept.has(at) ? place : undefined));
};

/**
 * `next` with each block named as the one it was in `before`. What is alike
 * at the start and at the end is the same, and so is what is alike in
 * between, in order. Of the others, between two of those, where the writing
 * was, the first is taken for the first and so on, so a paragraph typed in is
 * still that paragraph.
 */
export const keep = (before: readonly Kept[], next: readonly Block[]): Kept[] => {
  const shorter = Math.min(before.length, next.length);
  let start = 0;
  while (start < shorter && before[start]!.html === next[start]!.html) start += 1;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end)!.html === next.at(-1 - end)!.html) end += 1;
  const [was, now] = [before.slice(start, before.length - end), next.slice(start, next.length - end)];
  const places = alike(was, now);
  /** Up to where the others may be: the next one that is alike. */
  const limits: number[] = [];
  for (let at = now.length - 1, limit = was.length; at >= 0; at -= 1) limits[at] = limit = places[at] ?? limit;
  let free = 0;
  const keys = now.map((_, at) => {
    const place = places[at] ?? (free < limits[at]! ? free : undefined);
    if (place !== undefined) free = place + 1;
    return place === undefined ? (named += 1) : was[place]!.key;
  });
  const all = [...before.slice(0, start).map(({ key }) => key), ...keys, ...before.slice(before.length - end).map(({ key }) => key)];
  return next.map((block, at) => ({ ...block, key: all[at]! }));
};

/** A point where the two sides meet: a line of the text, and how far down the preview it is drawn. */
export type Mark = readonly [line: number, top: number];

/**
 * From a line to how far down it is drawn (`from` 0, `to` 1), or back (1, 0),
 * between the marks on either side of it. `marks` go down both ways.
 */
export const across = (marks: readonly Mark[], from: 0 | 1, to: 0 | 1, value: number): number => {
  const after = marks.findIndex((mark) => mark[from] >= value);
  if (after === 0) return marks[0]![to];
  if (after === -1) return marks.at(-1)?.[to] ?? 0;
  const [low, high] = [marks[after - 1]!, marks[after]!];
  const share = (value - low[from]) / (high[from] - low[from]);
  return low[to] + share * (high[to] - low[to]);
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { keptThrough } from "./blocks.harness";

declare namespace keep {
  /** Which of the blocks a, b, c, d are still themselves, by where each was: `null` for a new one. */
  export type Names = Table<
    typeof keptThrough,
    [
      [args: [before: "a b c d", next: "a b c d"], expected: [0, 1, 2, 3]],
      /** typed in */
      [args: [before: "a b c d", next: "a bb c d"], expected: [0, 1, 2, 3]],
      /** one put in, at the top and in the middle; two taken out */
      [args: [before: "a b c d", next: "x a b c d"], expected: [null, 0, 1, 2, 3]],
      [args: [before: "a b c d", next: "a b x c d"], expected: [0, 1, null, 2, 3]],
      [args: [before: "a b c d", next: "a d"], expected: [0, 3]],
      /** one like its neighbor put in beside it */
      [args: [before: "a a b", next: "a a a b"], expected: [0, 1, null, 2]],
      /** written in at both ends of what is read */
      [args: [before: "a b c d e", next: "x a b c d ee"], expected: [null, 0, 1, 2, 3, 4]],
      [args: [before: "a b c d e f", next: "aa c dd e"], expected: [0, 2, 3, 4]],
      [args: [before: "a - b - c", next: "x a - b - y cc"], expected: [null, 0, 1, 2, 3, 4, null]],
      /** one taken elsewhere is a new one there */
      [args: [before: "a b c d", next: "c a b d"], expected: [null, 0, 1, 3]],
      [args: [before: "", next: "a b"], expected: [null, null]],
      [args: [before: "a b", next: ""], expected: []],
    ]
  >;
}

declare namespace across {
  /** Between two marks by share, past the last at the last, both ways. */
  export type There = Expect<Invoke<typeof across, [marks: [[1, 0], [3, 100], [5, 100], [9, 300]], from: 0, to: 1, value: 2]>, "=", 50>;
  export type Back = Expect<Invoke<typeof across, [marks: [[1, 0], [3, 100], [5, 100], [9, 300]], from: 1, to: 0, value: 200]>, "=", 7>;
  export type PastTheLast = Expect<Invoke<typeof across, [marks: [[1, 0], [3, 100]], from: 0, to: 1, value: 40]>, "=", 100>;
  export type BeforeTheFirst = Expect<Invoke<typeof across, [marks: [[4, 20], [5, 40]], from: 0, to: 1, value: 1]>, "=", 20>;
  export type Nothing = Expect<Invoke<typeof across, [marks: [], from: 0, to: 1, value: 3]>, "=", 0>;
}
