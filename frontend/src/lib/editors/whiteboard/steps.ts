/**
 * Worked steps: what a `steps` shape holds, and how it is changed.
 *
 * A column of math lines, each with a short reason, checked one against the
 * one before (`mathcheck.ts`). In the board's text, one record's props:
 *
 *   "steps": {
 *     "k3f9": { "index": "a1", "text": "2x + 3 = 7", "why": { "text": "" } },
 *     "p20q": { "index": "a2", "text": "2x = 4", "why": { "text": "subtract 3" } }
 *   }
 *
 * WHY THIS SHAPE OF DATA -- several students in one derivation at once:
 *
 *   KEYED BY ID, not a list. Two people adding a step at once add two keys,
 *     never two items at one position of an array.
 *   REMOVED BY A FLAG. A removed step is `"gone": true` and stays in the
 *     text (`removeStep`, below, says why).
 *   ORDER IS A VALUE. Each step's `index` is a fractional index (a string
 *     that sorts between its neighbors'; see ORDER KEYS below): moving a step changes that one token, so two people moving it
 *     at once leave one place for it -- one side wins -- where moving an item
 *     in an array, as a removal and an insertion, could leave it twice.
 *     Two steps added at one place at once get the same index, and are told
 *     apart by id, the same way on every client.
 *   THE TEXT IS UNDER `text` KEYS. On a board, strings under a key called
 *     `text` are typed a character at a time and merged (`BOARD` in
 *     `settling.ts`): two people typing into one line, or one reason,
 *     keep both. That is why the reason is `{ "text": … }` and not a string
 *     of its own -- it is text too.
 *
 * The shape's validator takes any JSON here and this file reads it
 * forgivingly, as the formats do: a step that a merge left odd is shown as
 * best it can be, never the whole shape refused and gone from the board.
 */

import { checkSteps, MARK, type Verdict } from "./mathcheck";

/**
 * One line of worked steps, as read: `text` is its LaTeX and `why` its
 * reason, both typed into by anybody; `index` orders the lines (see
 * {@link indexBetween}).
 */
export type Step = { id: string; index: string; text: string; why: string };

/** The props' `steps` as written: id -> step. */
export type StepsJson = Record<string, { index: string; text: string; why: { text: string }; gone?: true }>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * ORDER KEYS: strings of base-62 digits, compared as strings, never ending
 * in the lowest digit -- so there is always room between two. Made here,
 * not by tldraw's own (`@tldraw/utils`, which this package does not
 * depend on, and which jitters its keys with `Math.random`): the same
 * edit gives the same key on every machine, and two people putting a step
 * in one place at once get one key, told apart by id.
 */
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const validIndex = (index: unknown): index is string =>
  typeof index === "string" && /^[0-9A-Za-z]+$/.test(index) && !index.endsWith("0");

/** A key strictly between `a` and `b` (`""`: the bottom; `null`: the top). Both valid, `a < b`. */
const midpoint = (a: string, b: string | null): string => {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const low = a ? DIGITS.indexOf(a[0]) : 0;
  const high = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (high - low > 1) return DIGITS[Math.round((low + high) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[low] + midpoint(a.slice(1), null);
};

/** A key after `a`, kept short for the common case -- a line added at the end. */
const after = (a: string): string => {
  const first = DIGITS.indexOf(a[0]);
  return first < DIGITS.length - 1 ? DIGITS[first + 1] : a[0] + after(a.slice(1) || "0");
};

/** The steps, in order: by index, then id. Whatever is not a step is left out. */
export const readSteps = (raw: unknown): Step[] => {
  if (!isObject(raw)) return [];
  const out: Step[] = [];
  for (const [id, one] of Object.entries(raw)) {
    if (!isObject(one) || one.gone === true) continue;
    const why = isObject(one.why) ? one.why.text : one.why;
    out.push({
      id,
      index: typeof one.index === "string" ? one.index : "",
      text: typeof one.text === "string" ? one.text : "",
      why: typeof why === "string" ? why : "",
    });
  }
  return out.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

/** A short random id for a new step. */
export const newStepId = () => Math.random().toString(36).slice(2, 8);

/** An index between two steps' (either may be missing: the ends). Never throws. */
export const indexBetween = (below: string | undefined, above: string | undefined): string => {
  // A key ending in zeros (tldraw's own can: `b10`) bounds the same as without them.
  const usable = (key: string | undefined) => (typeof key === "string" ? key.replace(/0+$/, "") : key);
  const a = validIndex(usable(below)) ? usable(below) : undefined;
  const b = validIndex(usable(above)) ? usable(above) : undefined;
  if (a !== undefined && (b === undefined || a >= b)) return after(a);
  return midpoint(a ?? "", b ?? null);
};

/** Steps as the props hold them, from a list (for a new shape). */
export const stepsJson = (list: { id?: string; text: string; why?: string }[]): StepsJson => {
  const out: StepsJson = {};
  let index: string | undefined;
  for (const one of list) {
    index = indexBetween(index, undefined);
    out[one.id ?? newStepId()] = { index, text: one.text, why: { text: one.why ?? "" } };
  }
  return out;
};

/**
 * CHANGES, each from the props' `steps` as they are now to what they become
 * -- the same object with one thing different, keys in the same order, so
 * the record's text changes in that one place and nowhere else.
 */
export const setStepText = (raw: unknown, id: string, field: "text" | "why", value: string): StepsJson => {
  const all = (isObject(raw) ? raw : {}) as StepsJson;
  const one = all[id];
  if (!isObject(one)) return all;
  return { ...all, [id]: field === "text" ? { ...one, text: value } : { ...one, why: { ...(isObject(one.why) ? one.why : {}), text: value } } };
};

/** A new empty step after `after` (or first, if undefined). Answers the new id too. */
export const addStep = (raw: unknown, after: string | undefined, text = "", why = "", id = newStepId()): { steps: StepsJson; id: string } => {
  const all = (isObject(raw) ? raw : {}) as StepsJson;
  const order = readSteps(all);
  const at = after === undefined ? -1 : order.findIndex((one) => one.id === after);
  const below = at >= 0 ? order[at].index : undefined;
  // Past any steps sharing this index (added at one place at once): after all of them.
  let next = at + 1;
  while (next < order.length && order[next].index === below) next++;
  const above = after === undefined ? order[0]?.index : order[next]?.index;
  return { steps: { ...all, [id]: { index: indexBetween(below, above), text, why: { text: why } } }, id };
};

/**
 * A step taken out: marked `"gone": true`, NOT deleted from the text. A
 * deletion inside a record is what concurrent typing into the removed step
 * strands -- the remains of somebody's keystrokes among deleted text, next
 * to steps added beside it -- and no deletion-only rule can tell those
 * remains from the steps around them. Marked, the step is still whole text:
 * typing into it merges like any typing and is simply never shown. Removing
 * still beats changing; it just does it by a flag.
 */
export const removeStep = (raw: unknown, id: string): StepsJson => {
  const all = (isObject(raw) ? raw : {}) as StepsJson;
  const one = all[id];
  if (!isObject(one) || one.gone === true) return all;
  return { ...all, [id]: { ...one, gone: true } };
};

/** One step up or down: its index changed to between its new neighbors. */
export const moveStep = (raw: unknown, id: string, by: -1 | 1): StepsJson => {
  const all = (isObject(raw) ? raw : {}) as StepsJson;
  const order = readSteps(all);
  const at = order.findIndex((one) => one.id === id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= order.length) return all;
  const [below, above] = by < 0 ? [order[to - 1]?.index, order[to].index] : [order[to].index, order[to + 1]?.index];
  return { ...all, [id]: { ...all[id], index: indexBetween(below, above) } };
};

/** A line as the tutor writes one; `id` (from the board's description) keeps an existing line. */
export type StepLine = { id?: string; latex: string; why?: string };

/**
 * Worked steps changed to the tutor's list, as a person would change them:
 * a kept line's text TYPED into (so a student typing in it at the same time
 * keeps their typing), new lines added where they go, lines left out
 * marked gone, and the order put right only where it is wrong.
 */
export function stepsAfter(raw: unknown, lines: StepLine[]): StepsJson {
  let steps = raw as StepsJson;
  const before = readSteps(steps);
  const knownIds = new Set(before.map((one) => one.id));
  const wantedIds: string[] = [];
  let previous: string | undefined;
  for (const line of lines) {
    if (line.id && knownIds.has(line.id)) {
      const was = before.find((one) => one.id === line.id)!;
      if (was.text !== line.latex) steps = setStepText(steps, line.id, "text", line.latex ?? "");
      if (line.why !== undefined && was.why !== line.why) steps = setStepText(steps, line.id, "why", line.why);
      previous = line.id;
    } else {
      const addition = addStep(steps, previous, line.latex ?? "", line.why ?? "");
      steps = addition.steps;
      previous = addition.id;
    }
    wantedIds.push(previous);
  }
  for (const one of before) if (!wantedIds.includes(one.id)) steps = removeStep(steps, one.id);
  // The order, if it is not yet the one asked for: every line's index written again, in that order.
  if (readSteps(steps).map((one) => one.id).join() !== wantedIds.join()) {
    let index: string | undefined;
    for (const id of wantedIds) {
      index = indexBetween(index, undefined);
      steps = { ...steps, [id]: { ...steps[id], index } };
    }
  }
  return steps;
}

// ── checking, cached ─────────────────────────────────────────────────────────

const cache = new Map<string, (Verdict | undefined)[]>();

/** Each step's verdict against the step before -- the same text always gives the same answer, so it is kept. */
export const verdicts = (steps: Step[]): (Verdict | undefined)[] => {
  const key = steps.map((one) => one.text).join("\u0000");
  let hit = cache.get(key);
  if (!hit) {
    hit = checkSteps(steps.map((one) => one.text));
    if (cache.size > 500) cache.clear();
    cache.set(key, hit);
  }
  return hit;
};

/** The steps as a reader -- the tutor -- wants them: each line, its reason, and the checker's verdict. */
export const describeSteps = (steps: Step[]) => {
  const stepVerdicts = verdicts(steps);
  return steps.map((one, n) => {
    const verdict = stepVerdicts[n];
    const check = verdict === undefined || verdict.mark === "given" ? undefined : `${MARK[verdict.mark]}${verdict.note ? ` ${verdict.note}` : ""}`;
    return { id: one.id, latex: one.text, ...(one.why ? { why: one.why } : {}), ...(check ? { check } : {}) };
  });
};
