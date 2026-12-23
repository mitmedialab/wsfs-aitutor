/**
 * A number line: what a `numberline` shape holds, and how it reads.
 *
 * What an algebra student draws for inequalities and intervals: points,
 * closed (•, included) or open (○, not), and intervals -- bounded, or rays
 * running off either end. Each interval is also SAID, both ways, under the
 * line: `-2 ≤ x < 5` and `[-2, 5)` -- the picture, the inequality and the
 * notation side by side is what the tool is for.
 *
 *   "min": -5, "max": 5, "step": 1, "variable": "x",
 *   "points":    { "p1": { "x": 3, "open": true, "text": "boundary" } },
 *   "intervals": { "i1": { "from": -2, "to": null, "fromOpen": false, "toOpen": true } }
 *
 * `null` is an end that runs off the line: -∞ for `from`, +∞ for `to`.
 * Points and intervals are KEYED BY ID, and removed by a flag (`"gone":
 * true`), for the same reasons as worked steps (`steps.ts`): two people adding at once add two, two dragging one
 * point leave one place for it (one side wins, a whole number each), and a
 * point's label is under `text`, so two people typing into it keep both.
 * Read forgivingly; the validator takes any JSON here.
 */
/** A point on the line, as {@link readLine} reads it: open (○) is not included, closed (•) is. */
export type Point = { id: string; x: number; open: boolean; label: string };
/** An interval, `from` ≤ `to`; a `null` end runs off the line. An open end is not included. */
export type Interval = { id: string; from: number | null; to: number | null; fromOpen: boolean; toOpen: boolean };
/** A number line as it is drawn: its range and spacing, its variable, and its points and intervals in order along it. */
export type Line = { min: number; max: number; step: number; variable: string; points: Point[]; intervals: Interval[] };

/** A shape's `points` prop: each point by id, its label under `text`. */
export type PointsJson = Record<string, { x: number; open: boolean; text: string }>;
/** A shape's `intervals` prop: each interval by id. */
export type IntervalsJson = Record<string, { from: number | null; to: number | null; fromOpen: boolean; toOpen: boolean }>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A short random id for a new point or interval. */
export const newItemId = () => Math.random().toString(36).slice(2, 8);

/** The line's range and spacing, made sensible whatever the props say. */
export const range = (props: { min?: unknown; max?: unknown; step?: unknown }) => {
  let min = finite(props.min) ? props.min : -5;
  let max = finite(props.max) ? props.max : 5;
  if (max <= min) [min, max] = max < min ? [max, min] : [min, min + 10];
  let step = finite(props.step) && props.step > 0 ? props.step : 1;
  // Never so many ticks the line is a smear (`range`'s `Sensible` test).
  while ((max - min) / step > 60) step *= 2;
  return { min, max, step };
};

/**
 * A shape's props as the line it draws: what is gone or cannot be placed is
 * left out, an interval whose ends were dragged past each other is turned
 * the right way round, and everything is sorted along the line. Never
 * throws.
 */
export const readLine = (props: Record<string, unknown>): Line => {
  const points: Point[] = [];
  for (const [id, one] of Object.entries(isObject(props.points) ? props.points : {})) {
    if (!isObject(one) || one.gone === true || !finite(one.x)) continue;
    points.push({ id, x: one.x, open: one.open === true, label: typeof one.text === "string" ? one.text : "" });
  }
  const intervals: Interval[] = [];
  for (const [id, one] of Object.entries(isObject(props.intervals) ? props.intervals : {})) {
    if (!isObject(one) || one.gone === true) continue;
    let from = finite(one.from) ? one.from : null;
    let to = finite(one.to) ? one.to : null;
    let [fromOpen, toOpen] = [one.fromOpen === true, one.toOpen === true];
    // Ends dragged past each other: the same interval, written the right way round.
    if (from !== null && to !== null && from > to) {
      [from, to] = [to, from];
      [fromOpen, toOpen] = [toOpen, fromOpen];
    }
    intervals.push({ id, from, to, fromOpen, toOpen });
  }
  points.sort((a, b) => a.x - b.x || (a.id < b.id ? -1 : 1));
  intervals.sort((a, b) => (a.from ?? -Infinity) - (b.from ?? -Infinity) || (a.id < b.id ? -1 : 1));
  const variable = typeof props.variable === "string" && /^[a-zA-Z]$/.test(props.variable) ? props.variable : "x";
  return { ...range(props), variable, points, intervals };
};

const number = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(4)))).replace("-", "−");

/** `[-2, 5)`, `(-∞, 3]`, `(-∞, ∞)`. */
export const notation = (one: Interval) =>
  `${one.from === null || one.fromOpen ? "(" : "["}${one.from === null ? "−∞" : number(one.from)}, ${one.to === null ? "∞" : number(one.to)}${one.to === null || one.toOpen ? ")" : "]"}`;

/** `-2 ≤ x < 5`, `x > 3`, `x ≤ -1`, `all real x`. */
export const inequality = (one: Interval, variable = "x") => {
  if (one.from === null && one.to === null) return `all real ${variable}`;
  if (one.from !== null && one.to !== null && one.from === one.to)
    return one.fromOpen || one.toOpen ? "nothing" : `${variable} = ${number(one.from)}`;
  if (one.from === null) return `${variable} ${one.toOpen ? "<" : "≤"} ${number(one.to!)}`;
  if (one.to === null) return `${variable} ${one.fromOpen ? ">" : "≥"} ${number(one.from)}`;
  return `${number(one.from)} ${one.fromOpen ? "<" : "≤"} ${variable} ${one.toOpen ? "<" : "≤"} ${number(one.to)}`;
};

/** `x` snapped to the line's spacing (or a tenth of it, finely). */
export const snap = (x: number, step: number, finely = false) => {
  const unit = finely ? step / 10 : step;
  return Number((Math.round(x / unit) * unit).toFixed(6));
};

/**
 * What a list with nothing in it holds: one item, gone already, so never
 * shown. An item is added after the one before it, comma and all, and two
 * added so at once are two items side by side. Into an empty `{}` each is
 * added WITHOUT a comma, and the first two points, put there at once, left a
 * line that did not parse until it was mended; with three people adding,
 * the mending could leave out somebody's.
 */
const NOTHING_YET = { none: { gone: true } };

/** Points and intervals as the props hold them, from lists (for a new shape, or the tutor). */
export const pointsJson = (list: { id?: string; x: number; open?: boolean; label?: string }[]): PointsJson =>
  list.length === 0
    ? (NOTHING_YET as unknown as PointsJson)
    : Object.fromEntries(list.map((one) => [one.id ?? newItemId(), { x: one.x, open: one.open === true, text: one.label ?? "" }]));
export const intervalsJson = (
  list: { id?: string; from: number | null; to: number | null; fromOpen?: boolean; toOpen?: boolean }[],
): IntervalsJson =>
  list.length === 0
    ? (NOTHING_YET as unknown as IntervalsJson)
    : Object.fromEntries(
        list.map((one) => [
          one.id ?? newItemId(),
          { from: one.from ?? null, to: one.to ?? null, fromOpen: one.fromOpen === true, toOpen: one.toOpen === true },
        ]),
      );

/** One item of `points` or `intervals` changed -- the same object otherwise, keys in order. */
export const changeItem = <T extends Record<string, unknown>>(raw: unknown, id: string, change: Partial<T[string]>): T => {
  const all = (isObject(raw) ? raw : {}) as T;
  const one = all[id];
  if (!isObject(one)) return all;
  return { ...all, [id]: { ...one, ...change } };
};
/** `raw` with the item `id` set to `value`, added if it is new. */
export const withItem = <T extends Record<string, unknown>>(raw: unknown, id: string, value: T[string]): T =>
  ({ ...((isObject(raw) ? raw : {}) as T), [id]: value });
/** Taken out by a flag, `"gone": true`, as a removed step is -- see `removeStep` in `steps.ts`. */
export const withoutItem = <T extends Record<string, unknown>>(raw: unknown, id: string): T => changeItem<T>(raw, id, { gone: true } as never);

/** A point as the tutor gives one: with the `id` of one already there to change it, without to add one. */
export type LinePoint = { id?: string; x: number; open?: boolean; label?: string };
/** An interval as the tutor gives one: with the `id` of one already there to change it, without to add one. */
export type LineInterval = { id?: string; from: number | null; to: number | null; fromOpen?: boolean; toOpen?: boolean };

/** Points or intervals changed to the tutor's list: kept by id, new ones added, the rest marked gone. */
export function itemsAfter<T extends { id?: string }>(raw: unknown, list: T[], json: (one: T) => Record<string, unknown>) {
  let all = (raw ?? {}) as Record<string, Record<string, unknown>>;
  const keep = new Set<string>();
  for (const one of list) {
    if (one.id && all[one.id] && all[one.id].gone !== true) {
      all = changeItem(all, one.id, json(one));
      keep.add(one.id);
    } else {
      const id = newItemId();
      all = withItem(all, id, json(one));
      keep.add(id);
    }
  }
  for (const [id, one] of Object.entries(all)) if (!keep.has(id) && one?.gone !== true) all = withoutItem(all, id);
  return all;
}

/** The line as the tutor reads it, and as it writes one; `reads` is each interval said both ways. */
export const describeLine = (line: Line) => ({
  min: line.min,
  max: line.max,
  step: line.step,
  variable: line.variable,
  points: line.points.map((one) => ({ id: one.id, x: one.x, open: one.open, ...(one.label ? { label: one.label } : {}) })),
  intervals: line.intervals.map((one) => ({
    id: one.id,
    from: one.from,
    to: one.to,
    fromOpen: one.fromOpen,
    toOpen: one.toOpen,
    reads: `${inequality(one, line.variable)}  ${notation(one)}`,
  })),
});

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace range {
  /** any props give a line that can be drawn: the right way round, a positive step, and no more than 60 ticks */
  export type Sensible = Table<
    typeof range,
    [
      [args: [props: { min: -5; max: 5; step: 1 }], expected: { min: -5; max: 5; step: 1 }],
      [args: [props: {}], expected: { min: -5; max: 5; step: 1 }],
      [args: [props: { min: 3; max: -2 }], expected: { min: -2; max: 3; step: 1 }],
      [args: [props: { min: 2; max: 2 }], expected: { min: 2; max: 12; step: 1 }],
      [args: [props: { min: 0; max: 10; step: -1 }], expected: { min: 0; max: 10; step: 1 }],
      /** 1000 ticks would be a smear: the step doubles until there are 60 or fewer */
      [args: [props: { min: 0; max: 1000; step: 1 }], expected: { min: 0; max: 1000; step: 32 }],
    ]
  >;
}

declare namespace readLine {
  /** removed items and points with nowhere to be are left out; the rest are sorted along the line */
  export type Forgiveness = Expect<
    Invoke<
      typeof readLine,
      [
        props: {
          variable: "xy";
          points: {
            p2: { x: 3; open: true; text: "boundary" };
            p1: { x: -1; open: false; text: 7 };
            gone: { x: 0; gone: true };
            nowhere: { x: "far" };
          };
          intervals: { i1: { from: 2; to: null; fromOpen: true } };
        },
      ]
    >,
    "=",
    {
      min: -5;
      max: 5;
      step: 1;
      variable: "x";
      points: [{ id: "p1"; x: -1; open: false; label: "" }, { id: "p2"; x: 3; open: true; label: "boundary" }];
      intervals: [{ id: "i1"; from: 2; to: null; fromOpen: true; toOpen: false }];
    }
  >;

  /** an interval whose ends were dragged past each other is the same interval, the right way round */
  export type EndsPastEachOther = Expect<
    Invoke<typeof readLine, [props: { variable: "t"; intervals: { i: { from: 5; to: -2; fromOpen: true; toOpen: false } } }]>,
    "matches",
    { variable: "t"; intervals: [{ id: "i"; from: -2; to: 5; fromOpen: false; toOpen: true }] }
  >;
}

declare namespace inequality {
  /** an interval said as an inequality, with a true minus sign */
  export type Wording = Table<
    typeof inequality,
    [
      [args: [one: { id: "i"; from: -2; to: 5; fromOpen: false; toOpen: true }], expected: "−2 ≤ x < 5"],
      [args: [one: { id: "i"; from: null; to: 3; fromOpen: false; toOpen: true }], expected: "x < 3"],
      [args: [one: { id: "i"; from: -1; to: null; fromOpen: false; toOpen: false }, variable: "t"], expected: "t ≥ −1"],
      [args: [one: { id: "i"; from: null; to: null; fromOpen: false; toOpen: false }], expected: "all real x"],
      [args: [one: { id: "i"; from: 3; to: 3; fromOpen: false; toOpen: false }], expected: "x = 3"],
      /** a single point with an open end holds nothing */
      [args: [one: { id: "i"; from: 3; to: 3; fromOpen: true; toOpen: false }], expected: "nothing"],
    ]
  >;
}

declare namespace notation {
  /** an interval in interval notation: an end off the line is always open */
  export type IntervalNotation = Table<
    typeof notation,
    [
      [args: [one: { id: "i"; from: -2; to: 5; fromOpen: false; toOpen: true }], expected: "[−2, 5)"],
      [args: [one: { id: "i"; from: null; to: 3; fromOpen: false; toOpen: false }], expected: "(−∞, 3]"],
      [args: [one: { id: "i"; from: 0.5; to: null; fromOpen: true; toOpen: false }], expected: "(0.5, ∞)"],
    ]
  >;
}
