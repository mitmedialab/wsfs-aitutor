/**
 * What a change to a board is, as edits of its text: never the record
 * written out again, only what changed in it.
 *
 * Whole tokens, and only the ones that differ (`tokenEdits`), so two people
 * changing one value leave two whole tokens for settling rather than one
 * spliced number; entry by entry where an object gains or loses one
 * (`structuralEdits`, `entryEdits`), so a removal touches only what it
 * removes; and a write made from a record read before somebody else's change
 * merged onto that change (`mergeOnto`), so it does not undo it.
 *
 * `TextRecords` (`text-records.ts`) writes with these; a notebook writes a
 * cell's fields with `entryEdits` (`notebook/model.ts`).
 */
import { jsonTextEdit, type Edit } from "../../json/compile";
import { type Node, type Span } from "../../json/parse";
import { splice } from "../../json/rebase";
import { order, WHITESPACE, type Entry } from "./board-file";

const end = (span: Span) => span.offset + span.length;

const TOKEN = /"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/y;

type Tokens = { texts: string[]; starts: number[]; ends: number[] };

/** `text[from, to)` as JSON tokens, or undefined if anything in it is not one. */
const tokenize = (text: string, from: number, to: number): Tokens | undefined => {
  const tokens: Tokens = { texts: [], starts: [], ends: [] };
  let at = from;
  for (;;) {
    // Checked BEFORE skipping whitespace: what follows the span is not the span's.
    if (at === to) return tokens;
    WHITESPACE.lastIndex = at;
    WHITESPACE.exec(text);
    at = WHITESPACE.lastIndex;
    if (at >= to) return at === to ? tokens : undefined;
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(text);
    if (match === null || TOKEN.lastIndex > to) return undefined;
    tokens.texts.push(match[0]);
    tokens.starts.push(at);
    tokens.ends.push(TOKEN.lastIndex);
    at = TOKEN.lastIndex;
  }
};

/**
 * Past this many cells, the part that differs is replaced in one piece rather
 * than aligned token by token -- still on token boundaries, so still safe to
 * merge, only less precise. A drag or a typed character is a handful.
 */
const ALIGNABLE = 40_000;

/**
 * The edits taking the value at `span` in `text` to the compact JSON `next`,
 * replacing whole tokens only. Undefined when the old text is not tokens.
 */
export const tokenEdits = (text: string, span: Span, next: string, textKey?: string): Edit[] | undefined => {
  const old = tokenize(text, span.offset, end(span));
  const now = tokenize(next, 0, next.length);
  if (old === undefined || now === undefined) return undefined;
  const a = old.texts;
  const b = now.texts;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n === 0 && m === 0) return [];

  /** Runs of change, as [old from, old to) replaced by [new from, new to). */
  const hunks: [number, number, number, number][] = [];
  if (n === 0 || m === 0 || n * m > ALIGNABLE) {
    hunks.push([head, head + n, head, head + m]);
  } else {
    // Longest common subsequence of the middle, then walked into hunks.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i * width + j] =
          a[head + i] === b[head + j]
            ? lcs[(i + 1) * width + j + 1] + 1
            : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    let i = 0;
    let j = 0;
    let open: [number, number, number, number] | undefined;
    const close = () => {
      if (open) hunks.push(open);
      open = undefined;
    };
    while (i < n || j < m) {
      if (i < n && j < m && a[head + i] === b[head + j] && lcs[i * width + j] === lcs[(i + 1) * width + j + 1] + 1) {
        close();
        i++;
        j++;
        continue;
      }
      open ??= [head + i, head + i, head + j, head + j];
      if (j < m && (i === n || lcs[i * width + j + 1] >= lcs[(i + 1) * width + j])) open[3] = head + ++j;
      else open[1] = head + ++i;
    }
    close();
  }

  const textKeyJson = textKey === undefined ? undefined : JSON.stringify(textKey);
  return hunks.map(([from, to, newFrom, newTo]) => {
    const content = b.slice(newFrom, newTo).join("");
    /**
     * TEXT IS TYPED, not replaced: one string under the text key changed to
     * another is written as the characters that changed, so two people
     * typing into one label at once merge, as they would in a text editor
     * (`settle.ts`). Everything else is a whole token.
     */
    if (
      textKeyJson !== undefined &&
      to - from === 1 &&
      newTo - newFrom === 1 &&
      a[from].startsWith('"') &&
      content.startsWith('"') &&
      from >= 2 &&
      a[from - 1] === ":" &&
      a[from - 2] === textKeyJson
    )
      return jsonTextEdit(old.starts[from], a[from], content);
    if (from < to) return { offset: old.starts[from], length: old.ends[to - 1] - old.starts[from], content };
    // Nothing removed: in after the token before, so it goes with what it follows.
    const offset = from > 0 ? old.ends[from - 1] : old.starts[0];
    return { offset, length: 0, content };
  });
};

/** A plain object: not null, not a list. */
export const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether some object inside gained or lost an entry between `before` and
 * `after` -- a step added to worked steps, a point removed from a number
 * line. Arrays are not looked into past a change of length: a stroke
 * growing is the token writer's business.
 */
export const hasEntryChanges = (before: unknown, after: unknown): boolean => {
  if (isPlain(before) && isPlain(after)) {
    const keys = Object.keys(before);
    if (keys.length !== Object.keys(after).length || keys.some((key) => !(key in after))) return true;
    return keys.some((key) => hasEntryChanges(before[key], after[key]));
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length)
    return before.some((one, i) => hasEntryChanges(one, after[i]));
  return false;
};

/**
 * The edits taking the value at `node` (in `text`) to `next` ENTRY BY ENTRY:
 * an object's removed entries taken out with a comma each, its new ones put
 * after its last kept entry, and what both have changed in place -- a
 * string under the text key a character at a time, anything else a whole
 * token. Undefined where it cannot be done so (damage, duplicate keys,
 * kept entries in a new order), and the caller aligns tokens instead.
 *
 * WHY NOT ALIGN TOKENS HERE TOO. Inside a record, an object of near-identical
 * entries -- empty steps are `{"index": …, "text": "", "why": {"text": ""}}`
 * apart from their index -- aligns to a shortest token diff that crosses
 * entries: removing one step can come out as rewriting its neighbor's index
 * and text into it and removing the neighbor. Alone that is the same text;
 * merged with somebody typing into the neighbor, their typing lands in
 * what was taken out. Entry by entry, a removal touches only what it removes.
 */
export const structuralEdits = (text: string, node: Node, next: unknown, underText: boolean): Edit[] | undefined => {
  if (!node.intact) return undefined;
  const now = JSON.stringify(next);
  if (node.kind === "object" && isPlain(next)) {
    const children = node.children;
    if (children.some((child) => child.duplicate !== undefined || !child.key || !child.property)) return undefined;
    const names = children.map((child) => child.key!.name);
    const keptNames = names.filter((name) => name in next);
    const order = Object.keys(next);
    if (order.slice(0, keptNames.length).join("\u0000") !== keptNames.join("\u0000")) return undefined;
    const edits: Edit[] = [];
    for (const child of children) {
      const name = child.key!.name;
      if (!(name in next)) continue;
      const inner = structuralEdits(text, child, next[name], name === "text");
      if (inner === undefined) return undefined;
      edits.push(...inner);
    }
    const additions = order.slice(keptNames.length).map((key) => `${JSON.stringify(key)}:${JSON.stringify(next[key])}`);
    const isGone = (i: number) => !(names[i] in next);
    // Removals: each run of removed entries with the comma before it (after it, for the first).
    for (let i = 0; i < children.length; ) {
      if (!isGone(i)) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < children.length && isGone(j + 1)) j++;
      if (i > 0) {
        const start = end(children[i - 1].property!);
        edits.push({ offset: start, length: end(children[j].property!) - start, content: "" });
      } else if (j < children.length - 1) {
        const start = children[i].property!.offset;
        edits.push({ offset: start, length: children[j + 1].property!.offset - start, content: "" });
      } else edits.push({ offset: node.offset + 1, length: node.length - 2, content: "" });
      i = j + 1;
    }
    if (additions.length > 0) {
      const last = [...children].reverse().find((child) => child.key!.name in next);
      if (last === undefined) {
        // Nothing kept: the inside written whole (it replaces the removals' edit, which was this span).
        return [{ offset: node.offset + 1, length: node.length - 2, content: additions.join(",") }];
      }
      const offset = end(last.property!);
      const content = `,${additions.join(",")}`;
      // A removal starting exactly here -- of the entries after the last kept one -- is one edit with it.
      const there = edits.find((edit) => edit.offset === offset && edit.length > 0);
      if (there) there.content = content;
      else edits.push({ offset, length: 0, content });
    }
    return edits;
  }
  if (node.kind === "array" && Array.isArray(next)) {
    if (node.children.length !== next.length) return tokenEdits(text, node, now, "text");
    const edits: Edit[] = [];
    for (const [i, child] of node.children.entries()) {
      const inner = structuralEdits(text, child, next[i], false);
      if (inner === undefined) return undefined;
      edits.push(...inner);
    }
    return edits;
  }
  const was = text.slice(node.offset, end(node));
  if (was === now) return [];
  if (underText && node.kind === "string" && typeof next === "string") return [jsonTextEdit(node.offset, was, now)];
  return [{ offset: node.offset, length: node.length, content: now }];
};

/**
 * Entries removed from and added to one object, as edits of its text.
 *
 * REMOVAL TAKES THE COMMA BEFORE an entry (the one after, only for the first
 * entry, which has none before it), and a run of neighbors goes as one edit.
 * Two people removing neighboring records at once then delete separate
 * commas, and the file stays valid. The JSON editor takes the comma AFTER
 * instead (`compile.ts`, `removal`), because with that rule a number edited
 * while its entry was removed cannot merge silently into its neighbor; a
 * board's entries are whole records, and the remains of an edit to a
 * removed record never parse as one, so they are found and dropped
 * (`shouldDrop`, in `settling.ts`). What does cost a board is the other rule's failure: two
 * people removing the last two records at once leave a dangling comma, which
 * nobody looking at the drawing would ever see to fix.
 *
 * A NEW ENTRY GOES AFTER the entry it sorts after (before the first, if it
 * sorts before everything), with the separator and colon the object already
 * uses. After, so it is typed against that entry's closing brace -- which a
 * concurrent removal of the NEXT entry does not take.
 */
export const entryEdits = (
  text: string,
  object: { span: Span; entries: Entry[] },
  removals: Set<string>,
  additions: { key: string; json: string }[],
  layout: { separator: string; colon: string; inside: string },
): Edit[] => {
  const { entries, span } = object;
  const edits: Edit[] = [];
  const isGone = (entry: Entry) => removals.has(entry.key);
  for (let i = 0; i < entries.length; ) {
    if (!isGone(entries[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < entries.length && isGone(entries[j + 1])) j++;
    if (i > 0) {
      const start = end(entries[i - 1].property);
      edits.push({ offset: start, length: end(entries[j].property) - start, content: "" });
    } else if (j < entries.length - 1) {
      const start = entries[i].property.offset;
      edits.push({ offset: start, length: entries[j + 1].property.offset - start, content: "" });
    } else {
      edits.push({ offset: span.offset + 1, length: span.length - 2, content: "" });
    }
    i = j + 1;
  }
  if (additions.length === 0) return edits;

  const keptEntries = entries.filter((entry) => !isGone(entry));
  const separator =
    entries.length >= 2 && text.slice(end(entries[0].property), entries[1].property.offset).includes(",")
      ? text.slice(end(entries[0].property), entries[1].property.offset)
      : layout.separator;
  const colon =
    entries.length >= 1 ? text.slice(end(entries[0].keySpan), entries[0].value.offset) : layout.colon;
  const entryText = (one: { key: string; json: string }) => JSON.stringify(one.key) + colon + one.json;
  const sortedAdditions = [...additions].sort((x, y) => order(x.key, y.key));

  if (keptEntries.length === 0) {
    const content = layout.inside.replace("$", sortedAdditions.map(entryText).join(separator));
    const inside = { offset: span.offset + 1, length: span.length - 2 };
    // Replaces the removals' edit, if they emptied it -- that was this span.
    return [{ ...inside, content }];
  }
  const after = new Map<number, string>();
  let first = "";
  for (const one of sortedAdditions) {
    const previous = keptEntries.findLast((entry) => order(entry.key, one.key) < 0);
    if (previous === undefined) first += entryText(one) + separator;
    else {
      const offset = end(previous.property);
      after.set(offset, (after.get(offset) ?? "") + separator + entryText(one));
    }
  }
  if (first !== "") edits.push({ offset: keptEntries[0].property.offset, length: 0, content: first });
  for (const [offset, content] of after) {
    // A removal starting exactly here -- of the entries after this one -- is
    // one edit with the insertion, not two at one place.
    const there = edits.find((edit) => edit.offset === offset && edit.length > 0);
    if (there) there.content = content;
    else edits.push({ offset, length: 0, content });
  }
  return edits;
};

/**
 * `base` changed to `mine` here, and to `theirs` elsewhere: both edits in
 * one string. Each edit is the one stretch it changed (`splice`, as
 * `json/rebase.ts` takes a keystroke); where they overlap, theirs stands and
 * ours goes just after it.
 */
const mergeTyping = (base: string, mine: string, theirs: string): string => {
  const ours = splice(base, mine);
  const other = splice(base, theirs);
  const [from, to] = [ours.at, ours.at + ours.removedCount];
  const shift = theirs.length - base.length;
  if (to <= other.at) return theirs.slice(0, from) + ours.insertedText + theirs.slice(to);
  if (from >= other.at + other.removedCount) return theirs.slice(0, from + shift) + ours.insertedText + theirs.slice(to + shift);
  // Overlapping: their edit stands, and what we typed goes just after it.
  const at = other.at + other.insertedText.length;
  return theirs.slice(0, at) + ours.insertedText + theirs.slice(at);
};

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A record changed from `base` to `mine` here while it became `theirs` in
 * the text: what it is with both. Where only one side changed a value,
 * that side's; where both did, a string under a `text` key gets both
 * edits (it is text, typed a character at a time) and anything else ours
 * -- the value this person just set. Keys in `theirs`' order (the text's),
 * so the edit that writes it touches only what changed.
 */
export const mergeOnto = (base: unknown, mine: unknown, theirs: unknown, key?: string): unknown => {
  if (sameJson(mine, base)) return theirs;
  if (sameJson(theirs, base) || sameJson(theirs, mine)) return mine;
  if (key === "text" && typeof base === "string" && typeof mine === "string" && typeof theirs === "string") return mergeTyping(base, mine, theirs);
  if (isPlain(mine) && isPlain(theirs)) {
    const was = isPlain(base) ? base : {};
    const out: Record<string, unknown> = {};
    for (const [k, value] of Object.entries(theirs)) {
      if (k in mine) out[k] = mergeOnto(was[k], mine[k], value, k);
      // Gone here, and not changed there since: gone.
      else if (!(k in was) || !sameJson(was[k], value)) out[k] = value;
    }
    for (const [k, value] of Object.entries(mine)) {
      if (k in theirs) continue;
      // Gone there, and not changed here since: gone.
      if (!(k in was) || !sameJson(was[k], value)) out[k] = value;
    }
    return out;
  }
  if (Array.isArray(base) && Array.isArray(mine) && Array.isArray(theirs) && base.length === mine.length && mine.length === theirs.length)
    return mine.map((value, n) => mergeOnto(base[n], value, theirs[n]));
  return mine;
};
