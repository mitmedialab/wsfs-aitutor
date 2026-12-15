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
export type Point = { id: string; x: number; open: boolean; label: string };
export type Interval = { id: string; from: number | null; to: number | null; fromOpen: boolean; toOpen: boolean };
export type Line = { min: number; max: number; step: number; variable: string; points: Point[]; intervals: Interval[] };

export type PointsJson = Record<string, { x: number; open: boolean; text: string }>;
export type IntervalsJson = Record<string, { from: number | null; to: number | null; fromOpen: boolean; toOpen: boolean }>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export const newItemId = () => Math.random().toString(36).slice(2, 8);

/** The line's range and spacing, made sensible whatever the props say. */
export const range = (props: { min?: unknown; max?: unknown; step?: unknown }) => {
  let min = finite(props.min) ? props.min : -5;
  let max = finite(props.max) ? props.max : 5;
  if (max <= min) [min, max] = max < min ? [max, min] : [min, min + 10];
  let step = finite(props.step) && props.step > 0 ? props.step : 1;
  // Never so many ticks the line is a smear.
  while ((max - min) / step > 60) step *= 2;
  return { min, max, step };
};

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

/** Points and intervals as the props hold them, from lists (for a new shape, or the tutor). */
export const pointsJson = (list: { id?: string; x: number; open?: boolean; label?: string }[]): PointsJson =>
  Object.fromEntries(list.map((one) => [one.id ?? newItemId(), { x: one.x, open: one.open === true, text: one.label ?? "" }]));
export const intervalsJson = (
  list: { id?: string; from: number | null; to: number | null; fromOpen?: boolean; toOpen?: boolean }[],
): IntervalsJson =>
  Object.fromEntries(
    list.map((one) => [
      one.id ?? newItemId(),
      { from: one.from ?? null, to: one.to ?? null, fromOpen: one.fromOpen === true, toOpen: one.toOpen === true },
    ]),
  );

/** One item of `points` or `intervals` changed -- the same object otherwise, keys in order. */
export const changedItem = <T extends Record<string, unknown>>(raw: unknown, id: string, change: Partial<T[string]>): T => {
  const all = (isObject(raw) ? raw : {}) as T;
  const one = all[id];
  if (!isObject(one)) return all;
  return { ...all, [id]: { ...one, ...change } };
};
export const withItem = <T extends Record<string, unknown>>(raw: unknown, id: string, value: T[string]): T =>
  ({ ...((isObject(raw) ? raw : {}) as T), [id]: value });
/** Taken out by a flag, `"gone": true`, as a removed step is -- see `removed` in `steps.ts`. */
export const withoutItem = <T extends Record<string, unknown>>(raw: unknown, id: string): T => changedItem<T>(raw, id, { gone: true } as never);

export type LinePoint = { id?: string; x: number; open?: boolean; label?: string };
export type LineInterval = { id?: string; from: number | null; to: number | null; fromOpen?: boolean; toOpen?: boolean };

/** Points or intervals changed to the tutor's list: kept by id, new ones added, the rest marked gone. */
export function itemsAfter<T extends { id?: string }>(raw: unknown, list: T[], json: (one: T) => Record<string, unknown>) {
  let all = (raw ?? {}) as Record<string, Record<string, unknown>>;
  const keep = new Set<string>();
  for (const one of list) {
    if (one.id && all[one.id] && all[one.id].gone !== true) {
      all = changedItem(all, one.id, json(one));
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

/** The line as the tutor reads it. */
export const describeLine = (line: Line) => ({
  range: [line.min, line.max],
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
