/**
 * What people at once leave in a format's keyed lists -- lists whose items
 * are told apart by an `id`: a deck's cards, a beat's tracks -- and how each
 * is put right, the same on every client.
 *
 * Deletions settling makes (`formatJudge`'s `extra`, in `format-judge.ts`):
 * a later copy of an item two people moved at once (`laterCopies`), a bare
 * value among the items (`listDebris`), commas left over (`strayCommas`).
 * One insertion every client makes alike, a comma between two whole items
 * (`missingSeparators`). And the last resort, a list still broken once all
 * of those have had their say, written out again (`listRewrite`, over
 * `mend`); `JsonDocument` (`document.ts`) decides when.
 */
import type * as Y from "yjs";

import { compile, targetOf, type Edit } from "./compile";
import { project, valueOf, type Json, type Node, type Projection, type Segment, type Span } from "./parse";
import { overlaps, within } from "./settle";
import { conflictsIn, forksIn, straysIn } from "./shared";
import { nodeAt } from "./paths";
import { layout } from "./plain";

/** Later copies of an id in a keyed list: removed, as compiled against this text, so the same on every client. */
export const laterCopies = (text: string, projection: Projection, lists: readonly Segment[][]): Edit[] => {
  const edits: Edit[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array" || list.broken) continue;
    const seenIds = new Set<string>();
    for (const item of list.children) {
      if (item.kind !== "object" || !item.intact) continue;
      const id = item.children.find((child) => child.key?.name === "id")?.value;
      if (typeof id !== "string") continue;
      if (!seenIds.has(id)) {
        seenIds.add(id);
        continue;
      }
      const compilation = compile(text, { op: "remove", target: targetOf(item) });
      if (compilation.ok && compilation.edits.every((edit) => edit.content === "")) edits.push(...compilation.edits);
    }
  }
  return edits;
};

/** Consecutive items of a keyed list, with the text between them. */
const gapsIn = (text: string, projection: Projection, lists: readonly Segment[][]) => {
  const out: { before: Node; after: Node; gap: string }[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array") continue;
    for (let n = 1; n < list.children.length; n++) {
      const [before, after] = [list.children[n - 1], list.children[n]];
      out.push({ before, after, gap: text.slice(before.offset + before.length, after.offset) });
    }
  }
  return out;
};

/**
 * What two people's concurrent removals and moves leave in a keyed list,
 * which nobody would type: a bare value among the items (the remains of a
 * removed one). Deletions, the same on every client.
 */
export const listDebris = (text: string, projection: Projection, lists: readonly Segment[][]): Edit[] => {
  /**
   * Only in text that parses. In broken text a "bare value" can be a
   * string the breakage left unterminated, running on into the next item;
   * removing it would take that item's text with it.
   */
  if (projection.root === undefined || projection.problems.length > 0) return [];
  const edits: Edit[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array") continue;
    for (const item of list.children) {
      if (item.kind === "object" || item.kind === "missing" || !item.intact) continue;
      const compilation = compile(text, { op: "remove", target: targetOf(item) });
      if (compilation.ok && compilation.edits.every((edit) => edit.content === "")) edits.push(...compilation.edits);
      else edits.push({ offset: item.offset, length: item.length, content: "" });
    }
  }
  // Extra commas between items are `strayCommas`'s: it takes only those beside something deleted.
  return edits;
};

/** Where two whole items of a keyed list touch with no comma between them -- `}{`. */
export const missingSeparators = (text: string, projection: Projection, lists: readonly Segment[][]): number[] =>
  gapsIn(text, projection, lists)
    .filter(({ before, after, gap }) => before.kind === "object" && after.kind === "object" && before.intact && after.intact && /^\s*$/.test(gap))
    .map(({ before }) => before.offset + before.length);

/** Whether a piece of JSON opens as many brackets as it closes, never closing one it did not open (strings aside). */
export const isBalanced = (piece: string) => {
  let depth = 0;
  for (const char of piece.replace(/"(?:[^"\\]|\\.)*"?/g, "")) {
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") if (--depth < 0) return false;
  }
  return depth === 0;
};

/** What was deleted from `sharedText`: the visible offset each piece sat at, and who wrote it. */
const deletionsIn = (sharedText: Y.Text) => {
  const deletions: { at: number; client: number }[] = [];
  let visible = 0;
  type Item = { id: { client: number }; deleted: boolean; countable: boolean; length: number; right: Item | null };
  for (let item = (sharedText as unknown as { _start: Item | null })._start; item !== null; item = item.right) {
    if (!item.countable) continue;
    if (item.deleted) deletions.push({ at: visible, client: item.id.client });
    else visible += item.length;
  }
  return { deletions, visible };
};

/**
 * Commas left over between a keyed list's items, where items were removed
 * at once -- `{a},\n ,\n {c}` or `{a},\n ]` when one person removed the
 * last item and another moved the one before it. Only in a gap that is
 * nothing but whitespace and commas, and only where something was deleted
 * inside that gap or insertions collided in it: a comma somebody just typed
 * by hand borders nothing deleted, so it is never taken. Keeps one comma between two items and none
 * at either end; the same on every client.
 */
export const strayCommas = (sharedText: Y.Text, text: string, projection: Projection, lists: readonly Segment[][]): Edit[] => {
  const { deletions, visible } = deletionsIn(sharedText);
  if (visible !== text.length) return [];
  /**
   * Or where insertions collided: two people adding an item at one place at
   * once each bring a comma (`{a},\n ,\n {b}`), with nothing deleted. Not
   * somebody's typing either -- one person's typing collides with nothing.
   */
  const collisions: Span[] = [...conflictsIn(sharedText), ...forksIn(sharedText)];
  if (deletions.length === 0 && collisions.length === 0) return [];
  const hasDeletionWithin = (from: number, to: number) =>
    deletions.some(({ at }) => at >= from && at <= to) || collisions.some((span) => overlaps(span, { offset: from, length: to - from }));
  const edits: Edit[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array" || text[list.offset] !== "[" || text[list.offset + list.length - 1] !== "]") continue;
    const items = list.children;
    if (items.some((item) => !item.intact)) continue;
    const bounds = [list.offset + 1, ...items.flatMap((item) => [item.offset, item.offset + item.length]), list.offset + list.length - 1];
    for (let gap = 0; gap < bounds.length; gap += 2) {
      const [from, to] = [bounds[gap], bounds[gap + 1]];
      const between = text.slice(from, to);
      if (!/^[\s,]*$/.test(between) || !hasDeletionWithin(from, to)) continue;
      const inner = gap > 0 && gap < bounds.length - 2;
      let hasKeptOne = !inner;
      for (let at = from; at < to; at++) {
        if (text[at] !== ",") continue;
        if (!hasKeptOne) hasKeptOne = true;
        else edits.push({ offset: at, length: 1, content: "" });
      }
    }
  }
  return edits;
};

const idOf = (value: Json | undefined) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && typeof value.id === "string" ? value.id : undefined;

/**
 * What a damaged keyed list is written back as: every item that still reads
 * whole AS IT IS NOW -- with whatever was typed into it since the list last
 * read cleanly -- and only the damaged ones as they last read. Writing the
 * whole last clean list back threw away typing in items the damage never
 * touched (the loss soaks counted it). Items are in the order they are in
 * now; an item the damage hides is put back after the one it followed. An
 * item whose id is nowhere in the text any more was removed, and stays so.
 */
const mend = (list: Node, last: Json[], text: string): Json[] => {
  const before = new Map(last.map((item) => [idOf(item), item] as const));
  /**
   * Only what is shaped like this list's items: a list the damage left
   * unclosed is read as running on into the NEXT list, whose items have ids
   * too -- a molecule's bonds, read as atoms, were written into its atoms
   * and the bonds list was gone (a four-person storm).
   */
  const keys = new Set(last.flatMap((item) => (item !== null && typeof item === "object" && !Array.isArray(item) ? Object.keys(item) : [])));
  const fits = (child: Node) => keys.size === 0 || child.children.every((one) => one.key === undefined || keys.has(one.key.name));
  const out: Json[] = [];
  const placedIds = new Set<string>();
  for (const child of list.children) {
    const id = child.kind === "object" ? child.children.find((one) => one.key?.name === "id")?.value : undefined;
    if (typeof id !== "string" || placedIds.has(id) || !fits(child)) continue;
    const now = child.intact ? valueOf(child) : undefined;
    const value = now !== undefined && idOf(now) === id ? now : before.get(id);
    if (value === undefined) continue;
    out.push(value);
    placedIds.add(id);
  }
  last.forEach((item, index) => {
    const id = idOf(item);
    if (id === undefined || placedIds.has(id) || !text.includes(JSON.stringify(id))) return;
    const after = last.slice(0, index).map(idOf).findLast((one) => one !== undefined && placedIds.has(one));
    out.splice(after === undefined ? 0 : out.findIndex((one) => idOf(one) === after) + 1, 0, item);
    placedIds.add(id);
  });
  return out;
};

/**
 * THE LAST RESORT's rewrite, as a notebook has: a keyed list that is still
 * broken after every rule has had its say, with more than one person's edits
 * in it -- pieces of tracks moved and removed at once, stitched together,
 * which no deletion can take apart -- written out whole again (`mend`).
 * Only where there are signs of people at once (insertions that collided,
 * forked, or were stranded), so a person's own unfinished edit is never
 * taken for damage. Where to write what, or nothing; `JsonDocument.repair`
 * decides when, and writes it.
 *
 * `text` and `projection` are `sharedText` as it is now, which has problems;
 * `lastGood` is the last reading of it that had none.
 */
export const listRewrite = (
  sharedText: Y.Text,
  text: string,
  projection: Projection,
  lastGood: Projection,
  keyedLists: readonly Segment[][],
): (Span & { json: string }) | undefined => {
  const signs: Span[] = [...conflictsIn(sharedText), ...forksIn(sharedText), ...straysIn(sharedText)];
  for (const path of keyedLists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array") continue;
    const span = { offset: list.offset, length: list.length };
    if (!projection.problems.some((problem) => within({ offset: problem.offset, length: 0 }, span))) continue;
    if (!signs.some((sign) => overlaps(sign, span))) continue;
    const good = nodeAt(lastGood, path);
    const last = good ? valueOf(good) : undefined;
    if (!Array.isArray(last)) continue;
    const value = mend(list, last, text);
    const lineStart = text.lastIndexOf("\n", list.offset - 1) + 1;
    const indent = /^[ \t]*/.exec(text.slice(lineStart))![0];
    const json = layout(value, indent);
    /**
     * Where the list is: as the parse read it, or by layout -- from its
     * `[` to the `]` at the indent of the line it opens on -- because a
     * string left open by the damage swallows what follows, and the parse
     * then reads the list as ending somewhere else entirely.
     */
    const close = text.indexOf(`\n${indent}]`, list.offset);
    const spans = [
      { offset: list.offset, length: list.length },
      ...(text[list.offset] === "[" && close > list.offset ? [{ offset: list.offset, length: close + indent.length + 2 - list.offset }] : []),
    ];
    for (const at of spans) {
      /**
       * Only a rewrite that leaves the whole text reading cleanly. A broken
       * list can be read as running on to the end of the file, and
       * replacing that span would take the document's closing brace too.
       */
      const after = text.slice(0, at.offset) + json + text.slice(at.offset + at.length);
      const projectionAfter = project(after, "json");
      if (projectionAfter.root === undefined || projectionAfter.problems.length > 0) continue;
      // ...and keeps every keyed list the document had: a span read too long takes the next list with it.
      if (keyedLists.some((other) => nodeAt(lastGood, other) !== undefined && nodeAt(projectionAfter, other) === undefined)) continue;
      return { offset: at.offset, length: at.length, json };
    }
  }
  return undefined;
};

/**
 * A field of the document left with no value at all (`"matrix": ,`), and what
 * to put there: its value as this client last read it. Settling keeps one of
 * two values set at once, but among three people the choices can go round --
 * one client drops A for B, another B for C, and the one who set A had just
 * replaced C -- and every value is dropped by somebody. Only where at least
 * three people's values were deleted, so a person half-way through retyping a
 * value by hand is not written over.
 */
export const missingValue = (sharedText: Y.Text, text: string, lastGood: Projection): (Span & { json: string }) | undefined => {
  const { deletions, visible } = deletionsIn(sharedText);
  if (visible !== text.length) return undefined;
  for (const node of lastGood.root?.kind === "object" ? lastGood.root.children : []) {
    if (node.key === undefined) continue;
    const key = JSON.stringify(node.key.name);
    for (let from = text.indexOf(key); from !== -1; from = text.indexOf(key, from + 1)) {
      const gap = /^\s*:(\s*)(?=[,}])/.exec(text.slice(from + key.length));
      if (gap === null) continue;
      const stop = from + key.length + gap[0].length;
      const start = stop - gap[1].length;
      if (new Set(deletions.flatMap(({ at, client }) => (at >= start && at <= stop ? [client] : []))).size < 3) continue;
      const json = lastGood.text.slice(node.offset, node.offset + node.length);
      const after = project(text.slice(0, stop) + json + text.slice(stop), "json");
      if (after.problems.length === 0 && nodeAt(after, node.path)?.offset === stop) return { offset: stop, length: 0, json };
    }
  }
  return undefined;
};
