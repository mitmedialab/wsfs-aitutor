/**
 * Objects that read whole, found in a text that may not.
 *
 * An edit to something somebody removed at that moment is left stranded where
 * it stood, against whatever stands there now -- and one stray quote is enough
 * for the parse to read everything after it as something else. So while a
 * file is broken, what in it is whole -- a card, a cell, a shape -- is found by
 * matching brackets from where one starts, and never by the parse.
 *
 * What is found so is what settling must not take (`spareWhole`): clearing up
 * what is left of a removed item goes by where characters were typed, and a
 * new item was often typed against the one that has gone.
 */
import type { Span } from "./parse";
import { overlaps } from "./settle";

/** Just past the end of the `{…}` starting at `from`, brackets matched outside strings; undefined if they do not match. */
const closeOf = (text: string, from: number): number | undefined => {
  const inner = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;
  inner.lastIndex = from;
  const open: string[] = [];
  for (let match = inner.exec(text); match !== null; match = inner.exec(text)) {
    const [token] = match;
    if (token === "{" || token === "[") open.push(token);
    else if (token === "}" || token === "]") {
      if (open.pop() !== (token === "}" ? "{" : "[")) return undefined;
      if (open.length === 0) return inner.lastIndex;
    }
  }
  return undefined;
};

/**
 * Every whole object in `text`, in order, none inside another. `start` (global)
 * matches where one can begin, up to its `{` or just before it, and what it
 * matches is part of the span; `reads` says whether the object's own text is
 * one.
 */
export const wholeObjectsIn = (text: string, start: RegExp, reads: (raw: string) => boolean = () => true): Span[] => {
  const out: Span[] = [];
  let past = 0;
  for (const match of text.matchAll(start)) {
    if (match.index < past) continue;
    const brace = text.indexOf("{", match.index);
    const stop = brace < 0 ? undefined : closeOf(text, brace);
    if (stop === undefined || !reads(text.slice(brace, stop))) continue;
    past = stop;
    out.push({ offset: match.index, length: stop - match.index });
  }
  return out;
};

const end = (span: Span) => span.offset + span.length;

/**
 * Of what is about to be deleted (`clearing`), the whole objects it would take
 * or cut the edge of, each with the separator before it: what a judge spares
 * (`Judge.spared`). A deletion strictly inside one is a change to that object,
 * and goes ahead.
 */
export const spareWhole = (text: string, wholes: readonly Span[], clearing: readonly Span[]): Span[] =>
  wholes
    .filter((one) => clearing.some((gone) => overlaps(gone, one) && !(gone.offset > one.offset && end(gone) < end(one))))
    .map((one) => {
      const separator = /[\s,]*$/.exec(text.slice(Math.max(0, one.offset - 64), one.offset))![0].length;
      return { offset: one.offset - separator, length: one.length + separator };
    });
