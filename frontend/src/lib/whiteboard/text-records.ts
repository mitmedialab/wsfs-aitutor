/**
 * A whiteboard's records, kept as JSON TEXT in the file's own shared `Y.Text`.
 *
 * The board is a projection of the text, the way the structured JSON editor
 * is (`lib/json`, starting at `json/parse.ts`): tldraw is one more
 * structured editor of the same document Monaco edits, and the text is the
 * only thing shared. That is what lets a board live in the file's ordinary
 * room -- kept by the server, stored as versions, restored from history --
 * and be opened as text by anybody who wants to see or fix what it says.
 *
 * THE FILE:
 *
 *   {
 *     "schema": {...tldraw's schema, one line...},
 *     "records": {
 *       "document:document": {...one record, one line...},
 *       "page:page": {...},
 *       "shape:abc": {...}
 *     }
 *   }
 *
 * One record per line, sorted by id, so a version's diff says which records
 * changed and a person can read it.
 *
 * READING (text -> records). Every change to the text, whoever made it, is
 * read back as records: a record whose text changed is parsed, and if it is a
 * record, it is what the board shows. A record whose text does not parse --
 * somebody is halfway through typing it -- is HELD: the board goes on showing
 * it as it last was, and will not change it, until the text is fixed.
 * Removals are only believed while the list of records itself parses, so a
 * stray bracket typed into the file does not make half the board vanish.
 *
 * WRITING (records -> text). A record the board changed is compared with its
 * text TOKEN BY TOKEN, and only the tokens that differ are replaced -- whole
 * tokens, as `lib/json/compile.ts` does it, so two people changing one value
 * leave two whole tokens for the conflict detector rather than one spliced
 * number. Dragging a shape rewrites its `x` and `y` and nothing else; a
 * stroke being drawn appends its new points before the `]`.
 *
 * WHY NOT THE JSON EDITOR'S OWN PARSE. `parse.ts` builds a node for every
 * value, which for a board of a hundred pen strokes is 80ms -- and a drag
 * writes every frame. Here the file is SCANNED for its top two levels only
 * (a few milliseconds, the same for any board), and a record is parsed only
 * when its text changed. The full, fault-tolerant parse runs only while the
 * file is broken at the level of the records, which is somebody editing it
 * by hand, and is where its problems have to be found and shown.
 *
 * CONFLICTS ARE SETTLED, NOT SHOWN. The JSON editor shows a conflict and lets
 * a person choose; a person dragging a shape cannot stop to choose. So every
 * client settles each conflict the SAME way on its own:
 *
 *   two people set one value at once   the higher client id's value is kept
 *   one value glued onto another        the same
 *   an edit to a record somebody        the edit is dropped -- removing a
 *     removed at the same moment         thing wins over changing it
 *
 * Every settlement only DELETES, and every client chooses the same
 * characters to delete, so clients that settle the same conflict at once
 * delete the same characters -- which Yjs merges into one deletion. (Two
 * clients each keeping a DIFFERENT side would delete both; that is why the
 * JSON editor leaves the choice to a person, and why this one never varies.)
 */
import type * as Y from "yjs";

import { applied, jsonTextEdit, type Edit } from "../json/compile";
import { project, walk, type Json, type Node, type Problem, type Projection, type Span } from "../json/parse";
import { isTyping, numberRun, overlaps, settlement, within, worthShowing, type Policy } from "../json/settle";
import { conflictsIn, forksIn, looksLikeEntry, strandedIn, typedAfter, write, type Conflict } from "../json/shared";

/** What a record must at least be: tldraw's records all have these. */
export type Recordlike = { id: string; typeName: string };

/** What somebody else's change did to the records: what {@link TextRecords.subscribe} hears. */
export type Change<T> = {
  /** Records added or changed, as they now stand. */
  put: T[];
  /** Ids no longer in the file. */
  removed: string[];
};

/** What the text says, as far as a board is concerned. */
export type Reading = {
  /**
   * `empty`: nothing written yet. `board`: records can be read from it.
   * `not-a-board`: it has text, and no list of records -- somebody's half-way
   * through editing it, or it was never a board.
   */
  status: "empty" | "board" | "not-a-board";
  /** Where the text does not parse, for whoever is going to fix it. */
  problems: Problem[];
  /** Records whose text is broken: shown as they last were, until fixed. */
  held: string[];
};

/** What {@link TextRecords.write}'s callback writes through. */
export type Writer<T> = {
  /** Add or replace a record, under its own id. */
  put: (record: T) => void;
  /** Take a record out, with its comma. */
  delete: (id: string) => void;
  /** Set the file's `"schema"`. */
  schema: (value: Json) => void;
};

/** How a {@link TextRecords} writes, and when it reads. */
export type Options = {
  /** Called after every write, so the file gets stored. */
  wrote?: () => void;
  /** Write nothing and settle nothing. */
  readonly?: boolean;
  /**
   * When to read what somebody else changed. Default: a microtask. The
   * board passes an animation frame -- one read per frame however many
   * updates arrived in it.
   */
  schedule?: (callback: () => void) => void;
};

// ── the file's shape ─────────────────────────────────────────────────────────

/** One `"key": value` of an object the scan read. */
export type Entry = {
  key: string;
  keySpan: Span;
  value: Span;
  /** From the key's opening quote to the value's end. */
  property: Span;
  /** False when the value's own text has a problem in it. */
  intact: boolean;
};

/** How well the scan of a board's text went: what a write can rely on. */
export type Shape = {
  /** The whole file scanned without a problem at the top two levels. */
  clean: boolean;
  /**
   * Whether each record's span is known exactly -- from the scan, or from
   * the file's own one-record-per-line layout -- rather than guessed by the
   * fault-tolerant parse, which lets a record missing its closing brace
   * swallow the records after it.
   */
  exact: boolean;
  /** Problems found reading it, when it was not clean. */
  problems?: Problem[];
  root: Span;
  members: Entry[];
  /** The value of `"records"`, when it is an object. */
  records?: {
    span: Span;
    entries: Entry[];
    /** Its own syntax -- the commas, keys and braces between records -- has no problem. */
    sound: boolean;
  };
};

const end = (span: Span) => span.offset + span.length;

const WHITESPACE = /[ \t\r\n]*/y;
const SCALAR = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const STRUCTURE = /[{}[\]"]/g;

/**
 * The top two levels of a board's text, or undefined if they are not clean
 * JSON -- in which case the slow, fault-tolerant parse is the one to ask.
 *
 * Inside a record it only matches brackets and skips strings: whether a
 * record is valid is `JSON.parse`'s question, asked of that record alone and
 * only when its text changed.
 */
export const scan = (text: string): Shape | undefined => {
  let at = 0;
  const space = () => {
    WHITESPACE.lastIndex = at;
    WHITESPACE.exec(text);
    at = WHITESPACE.lastIndex;
  };
  const string = (): Span | undefined => {
    if (text[at] !== '"') return undefined;
    const start = at;
    let from = at + 1;
    for (;;) {
      const quote = text.indexOf('"', from);
      if (quote < 0) return undefined;
      let slashes = 0;
      for (let back = quote - 1; text[back] === "\\"; back--) slashes++;
      if (slashes % 2 === 0) {
        at = quote + 1;
        return { offset: start, length: at - start };
      }
      from = quote + 1;
    }
  };
  const value = (): Span | undefined => {
    const start = at;
    const first = text[at];
    if (first === '"') return string();
    if (first === "{" || first === "[") {
      const open: string[] = [first];
      let from = at + 1;
      while (open.length > 0) {
        STRUCTURE.lastIndex = from;
        const found = STRUCTURE.exec(text);
        if (found === null) return undefined;
        const char = found[0];
        if (char === '"') {
          at = found.index;
          if (string() === undefined) return undefined;
          from = at;
          continue;
        }
        from = found.index + 1;
        if (char === "{" || char === "[") {
          open.push(char);
          continue;
        }
        if ((char === "}") !== (open.pop() === "{")) return undefined;
      }
      at = from;
      return { offset: start, length: at - start };
    }
    SCALAR.lastIndex = at;
    if (SCALAR.exec(text) === null) return undefined;
    at = SCALAR.lastIndex;
    return { offset: start, length: at - start };
  };
  /** An object's members; `inner` says how to read each value. */
  const object = (inner: (key: string) => Span | undefined): { span: Span; entries: Entry[] } | undefined => {
    if (text[at] !== "{") return undefined;
    const start = at++;
    const entries: Entry[] = [];
    const seen = new Set<string>();
    space();
    if (text[at] === "}") {
      at++;
      return { span: { offset: start, length: at - start }, entries };
    }
    for (;;) {
      space();
      const keySpan = string();
      if (keySpan === undefined) return undefined;
      let key: string;
      try {
        key = JSON.parse(text.slice(keySpan.offset, end(keySpan))) as string;
      } catch {
        return undefined;
      }
      // A duplicate is something the slow parse knows how to show.
      if (seen.has(key)) return undefined;
      seen.add(key);
      space();
      if (text[at] !== ":") return undefined;
      at++;
      space();
      const span = inner(key);
      if (span === undefined) return undefined;
      entries.push({
        key,
        keySpan,
        value: span,
        property: { offset: keySpan.offset, length: end(span) - keySpan.offset },
        intact: true,
      });
      space();
      if (text[at] === ",") {
        at++;
        continue;
      }
      if (text[at] !== "}") return undefined;
      at++;
      return { span: { offset: start, length: at - start }, entries };
    }
  };

  let records: Shape["records"];
  space();
  const root = object((key) => {
    if (key !== "records" || text[at] !== "{") return value();
    const read = object(value);
    if (read === undefined) return undefined;
    records = { ...read, sound: true };
    return read.span;
  });
  if (root === undefined) return undefined;
  space();
  if (at !== text.length) return undefined;
  return { clean: true, exact: true, root: root.span, members: root.entries, records };
};

const RECORD_LINE = /^ *("(?:[^"\\]|\\.)*") *: *(.*?)(,?)\s*$/;

/**
 * The file read by its LAYOUT, when the scan failed: one record per line
 * between `"records": {` and its closing brace, as every board is written.
 *
 * `JSON.stringify` never writes a raw newline, so however broken the inside
 * of a record is -- an unclosed bracket, two values glued together -- its
 * line is still exactly its span. Undefined when the file is not laid out
 * like that (somebody formatted it by hand), and then only the fault-
 * tolerant parse is left.
 */
export const byLines = (text: string): Shape | undefined => {
  const lines = text.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const open = lines.findIndex((line) => /^\s*"records"\s*:\s*\{\s*$/.test(line));
  if (open < 0) return undefined;
  const close = lines.findIndex((line, n) => n > open && /^\s*\}\s*,?\s*$/.test(line));
  if (close < 0) return undefined;
  const entries: Entry[] = [];
  const problems: Problem[] = [];
  const seen = new Set<string>();
  let sound = true;
  for (let n = open + 1; n < close; n++) {
    const line = lines[n];
    if (line.trim() === "") continue;
    const found = RECORD_LINE.exec(line);
    if (found === null) return undefined;
    const [, quoted, value, comma] = found;
    let key: string;
    try {
      key = JSON.parse(quoted) as string;
    } catch {
      return undefined;
    }
    const keyOffset = starts[n] + line.indexOf(quoted);
    const valueOffset = starts[n] + line.indexOf(value, line.indexOf(quoted) + quoted.length);
    const last = lines.slice(n + 1, close).every((rest) => rest.trim() === "");
    if ((comma === ",") === last || seen.has(key)) {
      sound = false;
      problems.push({
        offset: starts[n],
        length: line.length,
        line: n + 1,
        message: seen.has(key) ? `${quoted} is here twice` : last ? "there is a comma after the last record" : "a comma is missing",
      });
    }
    seen.add(key);
    entries.push({
      key,
      keySpan: { offset: keyOffset, length: quoted.length },
      value: { offset: valueOffset, length: value.length },
      property: { offset: keyOffset, length: valueOffset + value.length - keyOffset },
      intact: true,
    });
  }
  const span = {
    offset: starts[open] + lines[open].indexOf("{"),
    length: starts[close] + lines[close].indexOf("}") + 1 - (starts[open] + lines[open].indexOf("{")),
  };
  const members: Entry[] = [];
  for (let n = 0; n < open; n++) {
    const found = /^\s*"schema"\s*:\s*(.*?),?\s*$/.exec(lines[n]);
    if (found === null) continue;
    const keyOffset = starts[n] + lines[n].indexOf('"schema"');
    const valueOffset = starts[n] + lines[n].indexOf(found[1], lines[n].indexOf('"schema"') + 8);
    let intact = true;
    try {
      JSON.parse(found[1]);
    } catch {
      intact = false;
    }
    members.push({
      key: "schema",
      keySpan: { offset: keyOffset, length: 8 },
      value: { offset: valueOffset, length: found[1].length },
      property: { offset: keyOffset, length: valueOffset + found[1].length - keyOffset },
      intact,
    });
  }
  return {
    clean: false,
    exact: true,
    root: { offset: 0, length: text.length },
    members,
    records: { span, entries, sound },
    problems,
  };
};

/** The same shape, from the fault-tolerant parse of a file that is not clean. */
const shapeOf = (projection: Projection): Shape | undefined => {
  const root = projection.root;
  if (root === undefined || root.kind !== "object") return undefined;
  const entriesOf = (node: typeof root): Entry[] =>
    node.children
      .filter((child) => child.key !== undefined && child.kind !== "missing" && child.duplicate !== "shadowed")
      .map((child) => ({
        key: child.key!.name,
        keySpan: { offset: child.key!.offset, length: child.key!.length },
        value: { offset: child.offset, length: child.length },
        property: child.property ?? child,
        intact: child.intact,
      }));
  const recordsNode = root.children.find(
    (child) => child.key?.name === "records" && child.kind === "object" && child.duplicate !== "shadowed",
  );
  return {
    clean: false,
    exact: false,
    root,
    members: entriesOf(root),
    records: recordsNode && {
      span: recordsNode,
      entries: entriesOf(recordsNode),
      sound: !recordsNode.broken && !root.broken && !recordsNode.children.some((one) => one.duplicate),
    },
  };
};

/** The text of a board holding `records`, as a new board is written. */
export const boardText = (schema: Json, records: Recordlike[]): string => {
  const lines = [...records]
    .sort((a, b) => order(a.id, b.id))
    .map((record) => `    ${JSON.stringify(record.id)}: ${JSON.stringify(record)}`);
  const list = lines.length === 0 ? "{}" : `{\n${lines.join(",\n")}\n  }`;
  return `{\n  "schema": ${JSON.stringify(schema)},\n  "records": ${list}\n}\n`;
};

// ── writing: whole tokens, and only the ones that changed ─────────────────────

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
    const found = TOKEN.exec(text);
    if (found === null || TOKEN.lastIndex > to) return undefined;
    tokens.texts.push(found[0]);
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

  const typed = textKey === undefined ? undefined : JSON.stringify(textKey);
  return hunks.map(([from, to, newFrom, newTo]) => {
    const content = b.slice(newFrom, newTo).join("");
    /**
     * TEXT IS TYPED, not replaced: one string under the text key changed to
     * another is written as the characters that changed, so two people
     * typing into one label at once merge, as they would in a text editor
     * (`settle.ts`). Everything else is a whole token.
     */
    if (
      typed !== undefined &&
      to - from === 1 &&
      newTo - newFrom === 1 &&
      a[from].startsWith('"') &&
      content.startsWith('"') &&
      from >= 2 &&
      a[from - 1] === ":" &&
      a[from - 2] === typed
    )
      return jsonTextEdit(old.starts[from], a[from], content);
    if (from < to) return { offset: old.starts[from], length: old.ends[to - 1] - old.starts[from], content };
    // Nothing removed: in after the token before, so it goes with what it follows.
    const offset = from > 0 ? old.ends[from - 1] : old.starts[0];
    return { offset, length: 0, content };
  });
};

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether some object inside gained or lost an entry between `before` and
 * `after` -- a step added to worked steps, a point removed from a number
 * line. Arrays are not looked into past a change of length: a stroke
 * growing is the token writer's business.
 */
export const entriesChanged = (before: unknown, after: unknown): boolean => {
  if (isPlain(before) && isPlain(after)) {
    const keys = Object.keys(before);
    if (keys.length !== Object.keys(after).length || keys.some((key) => !(key in after))) return true;
    return keys.some((key) => entriesChanged(before[key], after[key]));
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length)
    return before.some((one, i) => entriesChanged(one, after[i]));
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
 * entries: removing one step can come out as rewriting its neighbour's index
 * and text into it and removing the neighbour. Alone that is the same text;
 * merged with somebody typing into the neighbour, their typing lands in
 * what was taken out. Entry by entry, a removal touches only what it removes.
 */
const structuralEdits = (text: string, node: Node, next: unknown, underText: boolean): Edit[] | undefined => {
  if (!node.intact) return undefined;
  const now = JSON.stringify(next);
  if (node.kind === "object" && isPlain(next)) {
    const children = node.children;
    if (children.some((child) => child.duplicate !== undefined || !child.key || !child.property)) return undefined;
    const names = children.map((child) => child.key!.name);
    const kept = names.filter((name) => name in next);
    const order = Object.keys(next);
    if (order.slice(0, kept.length).join("\u0000") !== kept.join("\u0000")) return undefined;
    const edits: Edit[] = [];
    for (const child of children) {
      const name = child.key!.name;
      if (!(name in next)) continue;
      const inner = structuralEdits(text, child, next[name], name === "text");
      if (inner === undefined) return undefined;
      edits.push(...inner);
    }
    const adding = order.slice(kept.length).map((key) => `${JSON.stringify(key)}:${JSON.stringify(next[key])}`);
    const gone = (i: number) => !(names[i] in next);
    // Removals: each run of removed entries with the comma before it (after it, for the first).
    for (let i = 0; i < children.length; ) {
      if (!gone(i)) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < children.length && gone(j + 1)) j++;
      if (i > 0) {
        const start = end(children[i - 1].property!);
        edits.push({ offset: start, length: end(children[j].property!) - start, content: "" });
      } else if (j < children.length - 1) {
        const start = children[i].property!.offset;
        edits.push({ offset: start, length: children[j + 1].property!.offset - start, content: "" });
      } else edits.push({ offset: node.offset + 1, length: node.length - 2, content: "" });
      i = j + 1;
    }
    if (adding.length > 0) {
      const last = [...children].reverse().find((child) => child.key!.name in next);
      if (last === undefined) {
        // Nothing kept: the inside written whole (it replaces the removals' edit, which was this span).
        return [{ offset: node.offset + 1, length: node.length - 2, content: adding.join(",") }];
      }
      const offset = end(last.property!);
      const content = `,${adding.join(",")}`;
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
 * What on a board is TEXT, typed into a character at a time: the `text` of
 * a label's rich text, and nothing else. Colours, ids, kinds and the rest
 * are atomic -- two people changing one leave one of them -- and tldraw
 * writes them so, a whole token at a time.
 */
export const BOARD: Policy = { text: (path, kind) => kind === "string" && path.at(-1) === "text" };

/**
 * The order records are written in: by id, except that the document record
 * comes FIRST. tldraw never removes it, so the first entry is never removed
 * -- which is what lets every removal take the comma BEFORE it (below).
 */
export const FIRST = "document:document";
/** Compares record ids in the order they are written: {@link FIRST}, then by id. */
export const order = (a: string, b: string) =>
  a === b ? 0 : a === FIRST ? -1 : b === FIRST ? 1 : a < b ? -1 : 1;

/**
 * Entries removed from and added to one object, as edits of its text.
 *
 * REMOVAL TAKES THE COMMA BEFORE an entry (the one after, only for the first
 * entry, which has none before it), and a run of neighbours goes as one edit.
 * Two people removing neighbouring records at once then delete separate
 * commas, and the file stays valid. The JSON editor takes the comma AFTER
 * instead (`compile.ts`, `removal`), because with that rule a number edited
 * while its entry was removed cannot merge silently into its neighbour; a
 * board's entries are whole records, and the remains of an edit to a
 * removed record never parse as one, so they are found and dropped
 * (`#strayed`). What does cost a board is the other rule's failure: two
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
  removing: Set<string>,
  adding: { key: string; json: string }[],
  layout: { separator: string; colon: string; inside: string },
): Edit[] => {
  const { entries, span } = object;
  const edits: Edit[] = [];
  const gone = (entry: Entry) => removing.has(entry.key);
  for (let i = 0; i < entries.length; ) {
    if (!gone(entries[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < entries.length && gone(entries[j + 1])) j++;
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
  if (adding.length === 0) return edits;

  const kept = entries.filter((entry) => !gone(entry));
  const separator =
    entries.length >= 2 && text.slice(end(entries[0].property), entries[1].property.offset).includes(",")
      ? text.slice(end(entries[0].property), entries[1].property.offset)
      : layout.separator;
  const colon =
    entries.length >= 1 ? text.slice(end(entries[0].keySpan), entries[0].value.offset) : layout.colon;
  const entryText = (one: { key: string; json: string }) => JSON.stringify(one.key) + colon + one.json;
  const sorted = [...adding].sort((x, y) => order(x.key, y.key));

  if (kept.length === 0) {
    const content = layout.inside.replace("$", sorted.map(entryText).join(separator));
    const inside = { offset: span.offset + 1, length: span.length - 2 };
    // Replaces the removals' edit, if they emptied it -- that was this span.
    return [{ ...inside, content }];
  }
  const after = new Map<number, string>();
  let first = "";
  for (const one of sorted) {
    const previous = kept.findLast((entry) => order(entry.key, one.key) < 0);
    if (previous === undefined) first += entryText(one) + separator;
    else {
      const offset = end(previous.property);
      after.set(offset, (after.get(offset) ?? "") + separator + entryText(one));
    }
  }
  if (first !== "") edits.push({ offset: kept[0].property.offset, length: 0, content: first });
  for (const [offset, content] of after) {
    // A removal starting exactly here -- of the entries after this one -- is
    // one edit with the insertion, not two at one place.
    const there = edits.find((edit) => edit.offset === offset && edit.length > 0);
    if (there) there.content = content;
    else edits.push({ offset, length: 0, content });
  }
  return edits;
};

// ── equality ─────────────────────────────────────────────────────────────────

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((one, index) => same(one, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && same(left[key], right[key]));
};

const isRecordFor = (id: string, value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (value as Recordlike).id === id &&
  typeof (value as Recordlike).typeName === "string";

/**
 * The keys, if `raw` is one or more whole `"key": value` entries (with the
 * comma that joins them to their neighbours); undefined if it is not.
 */
const wholeEntries = (raw: string): string[] | undefined => {
  const inner = raw.trim().replace(/^,/, "").replace(/,$/, "");
  if (!inner.trim().startsWith('"')) return undefined;
  try {
    const parsed = JSON.parse(`{${inner}}`) as unknown;
    if (!isPlain(parsed)) return undefined;
    return Object.keys(parsed);
  } catch {
    return undefined;
  }
};

/** One stretch replaced: where `before` and `after` differ, as one edit. */
const stretch = (before: string, after: string) => {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { from: head, to: before.length - tail, insert: after.slice(head, after.length - tail) };
};

/** `base` changed to `mine` here, and to `theirs` elsewhere: both edits in one string. */
const bothTyped = (base: string, mine: string, theirs: string): string => {
  const ours = stretch(base, mine);
  const other = stretch(base, theirs);
  const moved = theirs.length - base.length;
  if (ours.to <= other.from) return theirs.slice(0, ours.from) + ours.insert + theirs.slice(ours.to);
  if (ours.from >= other.to) return theirs.slice(0, ours.from + moved) + ours.insert + theirs.slice(ours.to + moved);
  // Overlapping: their edit stands, and what we typed goes just after it.
  const at = other.from + other.insert.length;
  return theirs.slice(0, at) + ours.insert + theirs.slice(at);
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
export const mergedOnto = (base: unknown, mine: unknown, theirs: unknown, key?: string): unknown => {
  if (sameJson(mine, base)) return theirs;
  if (sameJson(theirs, base) || sameJson(theirs, mine)) return mine;
  if (key === "text" && typeof base === "string" && typeof mine === "string" && typeof theirs === "string") return bothTyped(base, mine, theirs);
  if (isPlain(mine) && isPlain(theirs)) {
    const was = isPlain(base) ? base : {};
    const out: Record<string, unknown> = {};
    for (const [k, value] of Object.entries(theirs)) {
      if (k in mine) out[k] = mergedOnto(was[k], mine[k], value, k);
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
    return mine.map((value, n) => mergedOnto(base[n], value, theirs[n]));
  return mine;
};

/** A whole JSON number or literal, or a whole string: what each half of a glued value must be. */
const GLUED_HALF = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null|"([^"\\]|\\.)*")$/;

/**
 * The values of some JSON text that run straight on into another -- `-2-1`,
 * `truefalse`, `"J""9"` -- outside strings: two set at once and glued, or
 * not, as who typed which half says. A string counts only as a property's
 * value: two strings side by side in a list are two items missing a comma.
 */
const gluedValues = (raw: string) => {
  const out: { offset: number; text: string }[] = [];
  const bare = /[0-9A-Za-z+\-.]/;
  /** Where the token starting at `at` ends. */
  const tokenEnd = (at: number) => {
    if (raw[at] === '"') {
      let i = at + 1;
      for (; i < raw.length && raw[i] !== '"'; i++) if (raw[i] === "\\") i++;
      return i + 1;
    }
    let i = at;
    while (i < raw.length && bare.test(raw[i])) i++;
    return i;
  };
  for (let i = 0; i < raw.length; ) {
    if (raw[i] !== '"' && !bare.test(raw[i])) {
      i++;
      continue;
    }
    const start = i;
    let tokens = 0;
    let strings = 0;
    while (i < raw.length && (raw[i] === '"' || bare.test(raw[i]))) {
      if (raw[i] === '"') strings++;
      i = tokenEnd(i);
      tokens++;
    }
    const text = raw.slice(start, i);
    const value = /:\s*$/.test(raw.slice(0, start));
    if (strings === 0 ? !GLUED_HALF.test(text) : tokens > 1 && value) out.push({ offset: start, text });
  }
  return out;
};

/** The parts of a Yjs `Item` read here. */
type Item = {
  deleted: boolean;
  length: number;
  countable: boolean;
  right: Item | null;
  id: { client: number; clock: number };
  origin: { client: number; clock: number } | null;
  rightOrigin: { client: number; clock: number } | null;
  content: { str?: string };
};

type Piece = ReturnType<typeof livePieces>[number];

/**
 * Whether two runs side by side were typed with neither knowing the other:
 * the right one was not typed after a character of the left, and the left's
 * next character, when it was typed, was not one of the right's. Typing into
 * a value always knows one of its neighbours.
 */
const blind = (text: Y.Text, left: Piece[], right: Piece[]) => {
  const among = (id: Item["origin"], pieces: Piece[]) =>
    id !== null &&
    pieces.some((piece) => piece.items.some((item) => item.id.client === id.client && id.clock >= item.id.clock && id.clock < item.id.clock + item.length));
  return !among(typedAfter(text, right[0].items[0]), left) && !among(left.at(-1)!.items.at(-1)!.rightOrigin, right);
};

/**
 * The live characters of `text[from, to)`, by who typed them: runs of one
 * client each, and whether deleted text lies just before a run.
 */
const livePieces = (text: Y.Text, from: number, to: number) => {
  const out: { offset: number; text: string; client: number; afterDeleted: boolean; items: Item[] }[] = [];
  let offset = 0;
  let deletedBefore = false;
  for (let item = (text as unknown as { _start: Item | null })._start; item !== null && offset < to; item = item.right) {
    if (item.deleted) {
      deletedBefore = true;
      continue;
    }
    if (!item.countable) continue;
    const str = item.content.str ?? "";
    const start = Math.max(from, offset);
    const stop = Math.min(to, offset + item.length);
    if (start < stop) {
      const piece = str.slice(start - offset, stop - offset);
      const last = out.at(-1);
      if (last && last.client === item.id.client && !deletedBefore) {
        last.text += piece;
        last.items.push(item);
      } else out.push({ offset: start, text: piece, client: item.id.client, afterDeleted: deletedBefore, items: [item] });
    }
    if (offset + item.length > from) deletedBefore = false;
    offset += item.length;
  }
  return out;
};

/** Whether `raw` is the text of the record called `id`. */
const parsesAs = (id: string, raw: string) => {
  try {
    return isRecordFor(id, JSON.parse(raw));
  } catch {
    return false;
  }
};

/** What the text is now, computed once per change to it. */
type Look = {
  text: string;
  status: Reading["status"];
  shape?: Shape;
  /** Only when the scan failed: the fault-tolerant parse, for its problems. */
  projection?: Projection;
};

// ── the records ──────────────────────────────────────────────────────────────

/**
 * A board's records as its file's shared text (see the top of this file):
 * read whenever the text changes, written only as edits of it. tldraw's
 * store is kept in step with it by `bindStore` (`binding.ts`).
 */
export class TextRecords<T extends Recordlike> {
  /** The file's shared text: the one truth. */
  readonly text: Y.Text;
  readonly options: Options;
  /** This board's own writes: read back by nobody, since it already knows them. */
  readonly origin = { board: Math.random().toString(36).slice(2) };
  /** Settlements, which are read back like anybody else's change. */
  readonly #settling = { settling: this.origin.board };

  /** Every record as this board last read or wrote it. */
  #current = new Map<string, T>();
  /** The text each record was last read from, so unchanged ones are not parsed again. */
  #raw = new Map<string, string>();
  #look: Look | undefined;
  #reading: Reading = { status: "empty", problems: [], held: [] };
  #scheduled = false;
  #destroyed = false;
  #listeners = new Set<(change: Change<T>) => void>();
  #readers = new Set<(reading: Reading) => void>();

  #observe = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    this.#look = undefined;
    if (transaction.origin === this.origin) return;
    /**
     * Typing into this board's text, on this machine: stored like any write.
     * Monaco's own way of saying a person typed starts only once the editor
     * has finished setting up, which on a page where it is the first editor
     * is seconds after it can be typed into.
     */
    if (transaction.local && (transaction.origin as { ytext?: unknown } | null)?.ytext === this.text)
      this.options.wrote?.();
    this.#schedule();
  };

  constructor(text: Y.Text, options: Options = {}) {
    this.text = text;
    this.options = options;
    text.observe(this.#observe);
    this.#read(this.#seen());
  }

  get size() {
    return this.#current.size;
  }

  get(id: string): T | undefined {
    return this.#current.get(id);
  }

  all(): T[] {
    return [...this.#current.values()];
  }

  get reading(): Reading {
    return this.#reading;
  }

  /** What `"schema"` says, if the file has one and it parses. */
  get schema(): Json | undefined {
    const look = this.#seen();
    const entry = look.shape?.members.find((one) => one.key === "schema");
    if (entry === undefined || !entry.intact) return undefined;
    try {
      return JSON.parse(look.text.slice(entry.value.offset, end(entry.value))) as Json;
    } catch {
      return undefined;
    }
  }

  /** Records put and removed by anybody else -- other people, Monaco, a restore. */
  subscribe(listener: (change: Change<T>) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Called now, and whenever what the text says about itself changes. */
  watch(reader: (reading: Reading) => void): () => void {
    this.#readers.add(reader);
    reader(this.#reading);
    return () => this.#readers.delete(reader);
  }

  /** Write a new board into an empty file. False if the file is not empty. */
  begin(schema: Json, records: T[]): boolean {
    if (this.options.readonly || this.text.toString().trim() !== "") return false;
    write(this.text, [{ offset: 0, length: this.text.length, content: boardText(schema, records) }], this.origin);
    for (const record of records) this.#current.set(record.id, JSON.parse(JSON.stringify(record)) as T);
    this.#raw.clear();
    this.#read(this.#seen());
    this.options.wrote?.();
    return true;
  }

  /**
   * Several changes as one edit of the text. Answers the ids it could NOT
   * write -- held records, or every change while the file is not a board --
   * so whoever asked can put back what the text still says.
   */
  write(edit: (writer: Writer<T>) => void): { refused: string[] } {
    const sets = new Map<string, T>();
    const deletes = new Set<string>();
    let schema: { value: Json } | undefined;
    edit({
      put: (record) => {
        deletes.delete(record.id);
        sets.set(record.id, record);
      },
      delete: (id) => {
        sets.delete(id);
        deletes.add(id);
      },
      schema: (value) => (schema = { value }),
    });
    const everything = [...sets.keys(), ...deletes];
    if (this.options.readonly) return { refused: everything };
    const look = this.#seen();
    const records = look.shape?.records;
    if (look.status !== "board" || look.shape === undefined || records === undefined)
      return { refused: everything };

    const { text } = look;
    const byKey = new Map(records.entries.map((entry) => [entry.key, entry]));
    const edits: Edit[] = [];
    const refused: string[] = [];
    /** What each record now is, and the text it now has -- or undefined, gone. */
    const written = new Map<string, { record: T; raw: string } | undefined>();
    const removing = new Set<string>();
    const adding: { key: string; json: string }[] = [];

    for (const id of deletes) {
      if (!byKey.has(id)) {
        written.set(id, undefined);
        continue;
      }
      if (!records.sound) refused.push(id);
      else {
        removing.add(id);
        written.set(id, undefined);
      }
    }
    for (const [id, record] of sets) {
      const json = JSON.stringify(record);
      const entry = byKey.get(id);
      if (entry === undefined) {
        if (!records.sound) {
          refused.push(id);
          continue;
        }
        adding.push({ key: id, json });
        written.set(id, { record: JSON.parse(json) as T, raw: json });
      } else {
        // Held: somebody is part-way through typing it, and it is theirs until it parses.
        const raw = text.slice(entry.value.offset, end(entry.value));
        if (!entry.intact || (this.#raw.get(id) !== raw && !parsesAs(id, raw))) {
          refused.push(id);
          continue;
        }
        /**
         * NOT READ YET: somebody else's change to this record reached the
         * text after this client last read it (reads wait for the next
         * frame), so `record` was made without it. Written as it is, the
         * difference from the text would take their change back out --
         * their keystrokes deleted by a keystroke of ours. So: ours merged
         * onto theirs (`mergedOnto`), and the read still to come tells
         * whoever asked what the record became.
         */
        const known = this.#raw.get(id);
        if (known !== undefined && known !== raw) {
          const merged = mergedOnto(JSON.parse(known), JSON.parse(json), JSON.parse(raw));
          const changed = this.#changes(text, entry.value, JSON.stringify(merged));
          edits.push(...changed.edits);
          written.set(id, { record: JSON.parse(json) as T, raw: json });
          continue;
        }
        const changed = this.#changes(text, entry.value, json);
        edits.push(...changed.edits);
        written.set(id, { record: JSON.parse(json) as T, raw: changed.after });
      }
    }
    if (removing.size > 0 || adding.length > 0)
      edits.push(
        ...entryEdits(text, records, removing, adding, {
          separator: ",\n    ",
          colon: ": ",
          inside: "\n    $\n  ",
        }),
      );
    if (schema !== undefined) {
      const json = JSON.stringify(schema.value);
      const entry = look.shape.members.find((one) => one.key === "schema");
      if (entry?.intact) edits.push(...this.#changes(text, entry.value, json).edits);
      else if (entry === undefined)
        edits.push(
          ...entryEdits(
            text,
            { span: look.shape.root, entries: look.shape.members },
            new Set(),
            [{ key: "schema", json }],
            { separator: ",\n  ", colon: ": ", inside: "\n  $\n" },
          ),
        );
    }

    if (edits.length > 0) {
      write(this.text, edits, this.origin);
      this.options.wrote?.();
    }
    for (const [id, now] of written) {
      if (now === undefined) {
        this.#current.delete(id);
        this.#raw.delete(id);
      } else {
        this.#current.set(id, now.record);
        this.#raw.set(id, now.raw);
      }
    }
    return { refused };
  }

  /** Read what has changed now, rather than when the schedule says. */
  flush() {
    this.#scheduled = false;
    if (this.#destroyed) return;
    let look = this.#seen();
    if (!this.options.readonly && this.#settle(look)) look = this.#seen();
    const change = this.#read(look);
    if (change.put.length > 0 || change.removed.length > 0)
      for (const listener of this.#listeners) listener(change);
  }

  destroy() {
    this.#destroyed = true;
    this.text.unobserve(this.#observe);
    this.#listeners.clear();
    this.#readers.clear();
  }

  // ── inside ─────────────────────────────────────────────────────────────────

  #schedule() {
    if (this.#scheduled || this.#destroyed) return;
    this.#scheduled = true;
    (this.options.schedule ?? queueMicrotask)(() => this.flush());
  }

  /** The text as a board, from the cache while the text has not changed. */
  #seen(): Look {
    if (this.#look) return this.#look;
    const text = this.text.toString();
    let look: Look;
    if (text.trim() === "") look = { text, status: "empty" };
    else {
      const scanned = scan(text) ?? byLines(text);
      if (scanned) look = { text, status: scanned.records ? "board" : "not-a-board", shape: scanned };
      else {
        const projection = project(text, "json");
        const shape = shapeOf(projection);
        look = { text, status: shape?.records ? "board" : "not-a-board", shape, projection };
      }
    }
    this.#look = look;
    return look;
  }

  /**
   * One value's new text as token edits -- or, failing that, the whole value
   * -- and the text it will have after them.
   */
  #changes(text: string, span: Span, json: string): { edits: Edit[]; after: string } {
    const slice = text.slice(span.offset, end(span));
    let edits: Edit[] | undefined;
    try {
      // Entries added or removed inside the record: written entry by entry (`structuralEdits`).
      const next = JSON.parse(json) as unknown;
      if (entriesChanged(JSON.parse(slice), next)) {
        const root = project(slice, "json").root;
        edits = root && structuralEdits(slice, root, next, false)?.map((edit) => ({ ...edit, offset: edit.offset + span.offset }));
      }
    } catch {
      edits = undefined;
    }
    edits ??= tokenEdits(text, span, json, "text");
    if (edits !== undefined) {
      const after = applied(
        slice,
        edits.map((edit) => ({ ...edit, offset: edit.offset - span.offset })),
      );
      try {
        if (JSON.stringify(JSON.parse(after)) === json) return { edits, after };
      } catch {
        /* falls through to replacing it whole */
      }
    }
    return { edits: [{ offset: span.offset, length: span.length, content: json }], after: json };
  }

  /** What changed since the last read, now in `#current`. */
  #read(look: Look): Change<T> {
    const put: T[] = [];
    const removed: string[] = [];
    const held: string[] = [];
    const records = look.shape?.records;
    if (look.status === "board" && records) {
      const seen = new Set<string>();
      for (const entry of records.entries) {
        seen.add(entry.key);
        if (!entry.intact) {
          held.push(entry.key);
          continue;
        }
        const raw = look.text.slice(entry.value.offset, end(entry.value));
        if (this.#raw.get(entry.key) === raw) continue;
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch {
          held.push(entry.key);
          continue;
        }
        if (!isRecordFor(entry.key, value)) {
          held.push(entry.key);
          continue;
        }
        this.#raw.set(entry.key, raw);
        if (!same(this.#current.get(entry.key), value)) {
          this.#current.set(entry.key, value as T);
          put.push(value as T);
        }
      }
      if (records.sound)
        for (const id of [...this.#current.keys()])
          if (!seen.has(id)) {
            this.#current.delete(id);
            this.#raw.delete(id);
            removed.push(id);
          }
    }
    this.#announce(look, held);
    return { put, removed };
  }

  #announce(look: Look, held: string[]) {
    const problems: Problem[] = [...(look.projection?.problems ?? look.shape?.problems ?? [])];
    if (problems.length === 0 && held.length > 0) {
      // One held record's own problems, to say where to look.
      const entry = look.shape?.records?.entries.find((one) => one.key === held[0]);
      if (entry) {
        const before = look.text.slice(0, entry.value.offset).split("\n").length - 1;
        const slice = look.text.slice(entry.value.offset, end(entry.value));
        const own = project(slice, "json").problems;
        problems.push(
          ...(own.length > 0 ? own : [{ offset: 0, length: slice.length, line: 1, message: "this is not a record" }]).map(
            (one) => ({ ...one, offset: one.offset + entry.value.offset, line: one.line + before }),
          ),
        );
      }
    }
    const next: Reading = { status: look.status, problems, held };
    const before = this.#reading;
    this.#reading = next;
    if (
      before.status !== next.status ||
      before.held.join("\n") !== next.held.join("\n") ||
      JSON.stringify(before.problems) !== JSON.stringify(next.problems)
    )
      for (const reader of this.#readers) reader(next);
  }

  /**
   * Settle every conflict there is to settle, the same way every client
   * does (see the top of this file). True if anything was written.
   */
  #settle(look: Look): boolean {
    if (look.status === "empty") return false;
    let all: Conflict[] | undefined;
    const edits = settlement(this.text, {
      matters: (conflict) => this.#matters(look, conflict, (all ??= [...conflictsIn(this.text), ...forksIn(this.text)])),
      // Numbers glued across a deletion: only in records that just changed.
      numbers: () => {
        const numbers: Span[] = [];
        for (const entry of look.shape?.records?.entries ?? []) {
          const raw = look.text.slice(entry.value.offset, end(entry.value));
          if (this.#raw.get(entry.key) === raw) continue;
          for (const node of walk(project(raw, "json").root))
            if (node.kind === "number") {
              const run = numberRun(raw, node);
              numbers.push({ offset: run.offset + entry.value.offset, length: run.length });
            }
        }
        return numbers;
      },
      strayed: (stray) => this.#strayed(look, stray),
      extra: () => this.#glued(look),
    });
    if (edits.length === 0) return this.#separate(look) || this.#rewriteDamaged(look);
    write(this.text, edits, this.#settling);
    this.options.wrote?.();
    return true;
  }

  /**
   * TWO VALUES SET AT ONCE, GLUED: `"x": -2-3`, `"open": truetrue`,
   * `"index": "J""9"`. One person set a value while another, who had already
   * seen a third person's setting of it, set it again over that: two
   * replacements of one value, but not siblings in the text -- the second
   * was typed against the third person's value, now deleted -- so no
   * conflict is found, and the seam test (`seamsIn`) wants a deleted right
   * neighbour, which this has not. What it does have: a value running
   * straight on into another, which is no value at all, the halves typed by
   * different people -- with deleted text between them, or side by side
   * with neither having seen the other's (`blind`). The higher client's half
   * is kept, as with any two values set at once. Deletions, chosen from the
   * shared structure: the same on every client.
   *
   * Left glued, the record would be rewritten whole (`#rewriteDamaged`), and
   * a record is a whole shape: every step of a derivation, and whatever
   * somebody had just typed into one.
   */
  #glued(look: Look): Edit[] {
    const edits: Edit[] = [];
    for (const entry of look.shape?.records?.entries ?? []) {
      const raw = look.text.slice(entry.value.offset, end(entry.value));
      if (this.#raw.get(entry.key) === raw || parsesAs(entry.key, raw)) continue;
      for (const token of gluedValues(raw)) {
        const [start, stop] = [token.offset, token.offset + token.text.length];
        const from = entry.value.offset + start;
        const pieces = livePieces(this.text, from, entry.value.offset + stop);
        for (let n = 1; n < pieces.length; n++) {
          const [left, right] = [pieces.slice(0, n), pieces.slice(n)];
          const text = (part: typeof pieces) => part.map((one) => one.text).join("");
          if (left.at(-1)!.client === right[0].client || !(right[0].afterDeleted || blind(this.text, left, right))) continue;
          if (!GLUED_HALF.test(text(left)) || !GLUED_HALF.test(text(right))) continue;
          const keepLeft = Math.max(...left.map((one) => one.client)) > Math.max(...right.map((one) => one.client));
          const gone = keepLeft ? right : left;
          edits.push({ offset: gone[0].offset, length: gone.reduce((sum, one) => sum + one.text.length, 0), content: "" });
          break;
        }
      }
    }
    return edits;
  }

  /**
   * Two whole entries inside a record touching with no comma between them
   * get one -- `{"a": 1}` and `{"b": 2}` added at once to an empty object
   * by two people come out as `{"a": 1"b": 2}`. An insertion, so not part of
   * settling, which only deletes; but the same one every client makes, at
   * the same place, and two of them made at once are two commas, which
   * settling takes back to one (a collision, one side kept). What
   * `JsonDocument` does for a keyed list's items. Only where two people's
   * insertions met (`#metAtOnce`).
   */
  #separate(look: Look): boolean {
    if (!look.shape?.exact || look.status !== "board") return false;
    const at: number[] = [];
    for (const entry of look.shape.records?.entries ?? []) {
      const raw = look.text.slice(entry.value.offset, end(entry.value));
      if (this.#raw.get(entry.key) === raw || parsesAs(entry.key, raw)) continue;
      for (const node of walk(project(raw, "json").root)) {
        if (node.kind !== "object" && node.kind !== "array") continue;
        for (let i = 1; i < node.children.length; i++) {
          const [before, after] = [node.children[i - 1], node.children[i]];
          if (!before.intact || !after.intact) continue;
          const [from, to] = [end(before.property ?? before), (after.property ?? after).offset];
          if (!/^\s*$/.test(raw.slice(from, to))) continue;
          if (this.#metAtOnce(entry.value.offset + from - 1, entry.value.offset + to + 1)) at.push(entry.value.offset + from);
        }
      }
    }
    if (at.length === 0) return false;
    write(this.text, at.map((offset) => ({ offset, length: 0, content: "," })), this.#settling);
    this.options.wrote?.();
    return true;
  }

  /**
   * Whether `text[from, to)` is where two people's insertions met: typed by
   * different clients, and nothing deleted there. A comma somebody deleted
   * leaves deleted text at the seam: that record is theirs, broken by hand
   * and held until they fix it, not mended behind their back.
   */
  #metAtOnce(from: number, to: number): boolean {
    const pieces = livePieces(this.text, from, to);
    if (pieces.length < 2 || pieces.slice(1).some((one) => one.afterDeleted)) return false;
    return pieces[0].client !== pieces.at(-1)!.client;
  }

  /**
   * THE LAST RESORT, once every rule above has had its say: a record that
   * still does not parse, with signs of more than one person inside it, is
   * written out whole again as this client last knew it.
   *
   * Merges of three or more people's edits to one record, some having seen
   * some of the others, can leave damage no deletion-only rule can tell from
   * somebody's typing. Rewriting is not deletion-only -- but every client
   * replaces the SAME span from the SAME place, so their rewrites land as one
   * conflict of whole values, settled on the next read like any other.
   *
   * SIGNS OF MORE THAN ONE PERSON: a conflict, a fork or a stray inside the
   * record. A record broken by one person typing into it has none, and is
   * left to them -- held, and shown as it was, until they finish.
   */
  #rewriteDamaged(look: Look): boolean {
    if (!look.shape?.exact || look.status !== "board") return false;
    const damaged = (look.shape.records?.entries ?? []).filter((entry) => {
      if (!this.#current.has(entry.key)) return false;
      // As it was last read or written, it parses: not parsed again.
      const raw = look.text.slice(entry.value.offset, end(entry.value));
      return this.#raw.get(entry.key) !== raw && !parsesAs(entry.key, raw);
    });
    if (damaged.length === 0) return false;
    const signs: Span[] = [...conflictsIn(this.text), ...forksIn(this.text), ...strandedIn(this.text)];
    const rewrites = damaged.filter((entry) => signs.some((sign) => overlaps(sign, entry.value)));
    if (rewrites.length === 0) return false;
    /**
     * INSERTED BEFORE the damaged value, then the value deleted -- not the
     * other way round. Typed after the character before the value, which is
     * live and nobody's run, rather than after the damaged value's last
     * character, which is somebody's: a rewrite typed against a run that
     * then loses would be taken for an edit of it and dropped (`builtOn`).
     */
    this.text.doc!.transact(() => {
      for (const entry of [...rewrites].sort((a, b) => b.value.offset - a.value.offset)) {
        const json = JSON.stringify(this.#current.get(entry.key));
        this.text.insert(entry.value.offset, json);
        this.text.delete(entry.value.offset + json.length, entry.value.length);
      }
    }, this.#settling);
    this.options.wrote?.();
    return true;
  }

  /** Whether a concurrent insertion made something nobody wrote -- the JSON editor's test. */
  #matters(look: Look, conflict: Conflict, all: Conflict[] = []): boolean {
    // Only where a record's span is known: a guessed one can hold the records after it.
    const entry = look.shape?.exact
      ? look.shape.records?.entries.find((one) => within(conflict, one.value))
      : undefined;
    if (entry) {
      const slice = look.text.slice(entry.value.offset, end(entry.value));
      const shifted: Conflict = {
        offset: conflict.offset - entry.value.offset,
        length: conflict.length,
        runs: conflict.runs.map((run) => ({
          ...run,
          pieces: run.pieces.map((piece) => ({ ...piece, offset: piece.offset - entry.value.offset })),
        })),
      };
      const projection = project(slice, "json");
      // Two people typing into one label: a merge, not a collision.
      if (isTyping(projection, shifted, BOARD)) return false;
      /**
       * Two people adding entries at one place inside a record -- a step
       * each, a point each -- leave whole entries side by side, never wrong
       * in themselves: the same as records between records (below). Judged
       * by what each run's span holds NOW, later edits inside it included,
       * since a conflict stays one for as long as neither side has heard
       * the other: an entry added rounds ago, typed into since, is judged
       * again whenever the record breaks for some other reason, and must
       * not be taken for a collision then.
       */
      /**
       * A collision INSIDE this one's span -- two people moving a step that
       * two others added at one place -- is settled first, on its own; this
       * one is judged on the next round, with what is inside it whole again.
       * Judged now, the step would not parse for the moves' glued indexes
       * and would be taken for a collision itself, and go.
       */
      if (all.some((other) => other !== conflict && within(other, conflict) && other.length < conflict.length && this.#matters(look, other, all)))
        return false;
      const added = conflict.runs.map((run) => wholeEntries(look.text.slice(run.pieces[0].offset, end(run.pieces.at(-1)!))));
      if (added.every((keys) => keys !== undefined)) {
        // Unless the same key, both times: two people removing one step at once both mark it `"gone": true`, and one of them goes.
        const all = added.flatMap((keys) => keys!);
        return new Set(all).size !== all.length;
      }
      return worthShowing(projection, shifted) !== undefined;
    }
    /**
     * BETWEEN RECORDS, two concurrent insertions are whole records side by
     * side, and never wrong in themselves -- even when the file is broken
     * for some other reason nearby. Settling one there would delete
     * somebody's new record, or what is left of it after later edits. The
     * one exception is the same id added twice: whole and valid, and one of
     * them has to go. Only ids nobody chose at random can do that, since
     * tldraw's own are random.
     */
    const list = look.shape?.records?.span;
    if (list !== undefined && within(conflict, { offset: list.offset + 1, length: list.length - 2 })) {
      if (look.shape?.clean) return false;
      const projection = look.projection ?? project(look.text, "json");
      const node = projection.root?.children.find((child) => child.key?.name === "records");
      return (node?.children ?? []).some(
        (child) => child.duplicate !== undefined && overlaps(child.property ?? child, conflict),
      );
    }
    // Around the list -- two people starting the same empty board.
    if (look.shape?.clean) return false;
    return worthShowing(look.projection ?? project(look.text, "json"), conflict) !== undefined;
  }

  /**
   * Whether an insertion stranded by deletions on both sides is the remains
   * of an edit to a removed record: outside every record there still is, and
   * either breaking the file or looking like a property.
   */
  #strayed(look: Look, stray: Conflict, all: Conflict[] = [stray]): boolean {
    const inRecord = look.shape?.records?.entries.some((entry) => {
      if (!within(stray, entry.property)) return false;
      return parsesAs(entry.key, look.text.slice(entry.value.offset, end(entry.value)));
    });
    if (inRecord) return false;
    /**
     * Or inside a record that no longer parses BECAUSE of it: the remains of
     * an edit to something removed from INSIDE a record that stayed -- a
     * step of worked steps, a point of a number line, a paragraph of a
     * label -- typed by somebody who had not yet heard it was removed. Taken
     * out, with whatever else was stranded in that record, the record
     * parses: they go. Without this the scan of the board, which looks no
     * deeper than the records, finds the file clean and keeps them, and the
     * record is left to the last resort (`#rewriteDamaged`) -- which writes
     * it whole from one client's copy, and with it that client's view of
     * everybody's edits to the record, the removal included or not.
     * Judged on the text alone, so every client drops the same.
     */
    /**
     * Or whole records itself: one added next to a record somebody removed
     * at the same moment, typed against that record's brace. It is a new
     * record, and it parses -- keep it.
     */
    const holdsRecords = look.shape?.records?.entries.some(
      (entry) =>
        within(entry.property, stray) &&
        parsesAs(entry.key, look.text.slice(entry.value.offset, end(entry.value))),
    );
    if (holdsRecords) return false;
    /**
     * Or a whole record VALUE for the key it sits under -- a record written
     * out whole (`#rewriteDamaged`) where earlier rounds left deleted text
     * behind: Yjs types an insertion after deleted text, so its neighbours
     * on both sides can be deleted ones, and it looks stranded. It is the
     * one part of that record nobody should drop.
     */
    const ownValue = look.shape?.records?.entries.some(
      (entry) => within(stray, entry.property) && parsesAs(entry.key, stray.runs[0].text),
    );
    if (ownValue) return false;
    /**
     * Otherwise it is part of no record: dropped when it looks like a
     * property, or whenever the file does not parse cleanly. Not only where
     * the parser points -- several people's edits to one removed record
     * strand several pieces side by side, and the parser names one place for
     * all of them, often the end of the file.
     */
    return looksLikeEntry(stray.runs[0].text) || !look.shape?.clean;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure, Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  addsAndRemoves,
  bothAdds,
  dragIsTwoTokens,
  everyPair,
  hearsTheText,
  holdsWhatIsBroken,
  keepsHandFormatting,
  labelsMerge,
  removeWinsOverChange,
  roundTrip,
  sameValueAtOnce,
  soak,
  startedTwice,
  strokeAppends,
  threeOnOneValue, escapes, mathHoldsUp, stepsTogether, tutorFixesWhileTyping, writtenBeforeRead, lineTogether, changedUnseen, movedUnseen } from "./text-records.harness";

declare namespace TextRecords {
  /** a new board: one record per line, document first, and another copy reads every record back */
  export type RoundTrip = Expect<
    Invoke<typeof roundTrip, []>,
    "=",
    { lines: 11; sorted: ["document:document", "page:page", "shape:a", "shape:m", "shape:z"]; readBack: 5; scans: true }
  >;

  /** dragging a shape writes its two numbers and nothing else */
  export type Drag = Expect<Invoke<typeof dragIsTwoTokens, []>, "=", { inserted: ["31.5", "40.25"]; record: 31.5 }>;

  /** a stroke being drawn appends its new point, and the stroke so far is not written again */
  export type Stroke = Expect<Invoke<typeof strokeAppends, []>, "=", { removed: ""; inserted: ',{"x":3,"y":4,"z":0.5}' }>;

  /** records added where they sort and removed with their commas -- several at once, the last ones too */
  export type Entries = Table<
    typeof addsAndRemoves,
    [
      [args: [add: ["k2", "a"], remove: ["f", "p"]], expected: { shapes: "a c k k2"; clean: true }],
      [args: [add: ["x"], remove: ["c", "f", "k", "p"]], expected: { shapes: "x"; clean: true }],
      [args: [add: [], remove: ["k", "p"]], expected: { shapes: "c f"; clean: true }],
      [args: [add: ["z"], remove: ["p"]], expected: { shapes: "c f k z"; clean: true }],
      [args: [add: ["b"], remove: ["c"]], expected: { shapes: "b f k p"; clean: true }],
    ]
  >;

  /** typing in the text reaches the board as the one record it changed */
  export type Hears = Expect<Invoke<typeof hearsTheText, []>, "=", [{ put: ["shape:m red"]; removed: [] }]>;

  /**
   * text that does not parse holds what it touches: shown as it was, not
   * written over, nothing removed while the list itself is broken -- and let
   * go once it is fixed
   */
  export type Held = Expect<
    Invoke<typeof holdsWhatIsBroken, []>,
    "=",
    {
      held: ["shape:m"];
      line: 7;
      refused: ["shape:m"];
      stillThere: 5;
      whenTheListBreaks: { status: "board"; count: 5; removed: 0 };
      fixed: 0;
    }
  >;

  /** a record laid out by hand keeps its layout when the board changes it */
  export type Formatting = Expect<Invoke<typeof keepsHandFormatting, []>, "=", { stillPretty: true; onlyTheNumber: true }>;

  /** two people move one shape at once: both end on the higher client's place */
  export type SameValue = Expect<Invoke<typeof sameValueAtOnce, []>, "=", { same: true; x: [222, 222]; text: 222 }>;

  /** one removes a shape while another changes it: gone for both, and the file clean */
  export type RemoveWins = Expect<Invoke<typeof removeWinsOverChange, []>, "=", { same: true; clean: true; shapes: [true, true] }>;

  /** two people add shapes in the same place at once: both stay */
  export type BothAdds = Expect<Invoke<typeof bothAdds, []>, "=", { same: true; clean: true; count: [7, 7] }>;

  /** two people start the same empty board at once: one board */
  export type StartedTwice = Expect<
    Invoke<typeof startedTwice, []>,
    "=",
    { same: true; clean: true; shapes: ["shape:first-1"] }
  >;

  /**
   * two people typing into one label at once keep both their typing --
   * text, merged a character at a time -- while two recolouring it at once
   * leave one colour: atomic, the higher client's
   */
  export type Labels = Expect<
    Invoke<typeof labelsMerge, []>,
    "=",
    { same: true; keystroke: " world"; label: "oh hello world"; color: "blue"; read: "oh hello world" }
  >;

  /** a change made to a value that then lost goes with it */
  export type BuiltOn = Expect<Invoke<typeof threeOnOneValue, []>, "=", { same: true; clean: true; meta: { note: "from b" } }>;

  /** every pair of things two people can do at once, to one record and to its neighbours, ends on one clean board */
  export type EveryPair = Expect<Invoke<typeof everyPair, []>, "=", { tried: 225; bad: [] }>;

  /**
   * two students at once in one worked-steps shape, each doing one thing:
   * typing into one line keeps both, typing into a line somebody removes
   * goes with it, two adding at one place keep both (in the same order
   * everywhere), two moving one line move it once, and two moves that
   * cross each leave a valid order
   */
  export type Steps = Table<
    typeof stepsTogether,
    [
      [args: ["type s1 0", "type s1 0"], expected: { same: true; clean: true; steps: ["+0+02x + 3 = 7 | ", "2x = 4 | subtract 3", "x = 2 | divide by 2"] }],
      [args: ["why s2", "why s2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "2x = 4 | so so subtract 3", "x = 2 | divide by 2"] }],
      [args: ["remove s2", "type s2 2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["type s2 2", "remove s2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["add s1", "add s1"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "new | ", "new | ", "2x = 4 | subtract 3", "x = 2 | divide by 2"] }],
      [args: ["add s2", "remove s2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "new | ", "x = 2 | divide by 2"] }],
      [args: ["up s2", "up s2"], expected: { same: true; clean: true; steps: ["2x = 4 | subtract 3", "2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["up s2", "type s2 2"], expected: { same: true; clean: true; steps: ["2x+0 = 4 | subtract 3", "2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["up s3", "down s1"], expected: { same: true; clean: true; steps: ["x = 2 | divide by 2", "2x = 4 | subtract 3", "2x + 3 = 7 | "] }],
    ]
  >;

  /**
   * somebody's typing has reached this client's text but not been read
   * when this client types: both kept, and a value set meanwhile too
   */
  export type BeforeRead = Expect<
    Invoke<typeof writtenBeforeRead, []>,
    "=",
    { same: true; steps: ["y2x + 3 = 7 | ", "2x = 4 | BBsubtract 3aa", "x = 2 | divide by 2"]; w: 555; store: "BBsubtract 3aa" }
  >;

  /**
   * two students at once on one number line's point: two drags leave one
   * place (the higher client's), a label typed by both keeps both, a drag
   * and a toggle both happen, removing beats changing, two adding add two
   */
  export type Line = Table<
    typeof lineTogether,
    [
      [args: ["drag 1", "drag 4"], expected: { same: true; clean: true; points: ["4o edge"] }],
      [args: ["label 1", "label 2"], expected: { same: true; clean: true; points: ["3o edge12"] }],
      [args: ["toggle", "drag 1"], expected: { same: true; clean: true; points: ["1• edge"] }],
      [args: ["toggle", "toggle"], expected: { same: true; clean: true; points: ["3• edge"] }],
      [args: ["remove", "drag 4"], expected: { same: true; clean: true; points: [] }],
      [args: ["add -1", "add -1"], expected: { same: true; clean: true; points: ["-1•", "-1•", "3o edge"] }],
    ]
  >;

  /** the tutor fixes a line while the student types its reason: both kept */
  export type TutorFix = Expect<
    Invoke<typeof tutorFixesWhileTyping, []>,
    "=",
    { same: true; steps: ["2x + 3 = 7 | ", "2x = 4 | minus 3", "x = 2 | "] }
  >;

  /**
   * THE GROUP: three to six students in worked steps and a number line for
   * forty rounds -- typing (backslashes and quotes too), erasing, adding,
   * removing and moving lines, dragging and adding points, drawing
   * intervals -- hearing each other at random. Nothing diverges or breaks,
   * and every character typed is accounted for: kept, erased by somebody,
   * or gone with a line somebody removed. None lost.
   */
  export type MathGroup = Configure<
    { timeout: 120_000 },
    Expect<Invoke<typeof mathHoldsUp, [seeds: 24, rounds: 40]>, "=", { failed: []; lost: 0; misplaced: 0; typedSome: true }>
  >;

  /** a point changed by two people who never saw each other's change, one of them over a third's: one value, not `-2-1` or `truefalse` */
  export type ChangedUnseen = Table<
    typeof changedUnseen,
    [
      [args: [field: "x", values: [-3, -2, -1]], expected: { same: true; clean: true; x: -1; open: true }],
      [args: [field: "x", values: [4, -2, 1]], expected: { same: true; clean: true; x: 1; open: true }],
      [args: [field: "open", values: [false, true, false]], expected: { same: true; clean: true; x: 3; open: false }],
    ]
  >;

  /** a step moved by two people who never saw each other's move: one place, not `"J""9"` -- and typing in another step kept */
  export type MovedUnseen = Expect<Invoke<typeof movedUnseen, []>, "=", { same: true; clean: true; steps: ["2x = 4", "y2x + 3 = 7", "x = 2"] }>;

  /** two to six people doing anything at once for forty rounds, hearing each other at random */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<{ timeout: 30_000 }, Expect<Invoke<typeof soak, [seeds: 8, rounds: 40]>, "=", []>>;
}

declare namespace JsonTextEdit {
  /** an edit of JSON text never starts or ends inside an escape: `\"` is replaced whole, and typing next to one keeps it */
  export type Escapes = Expect<
    Invoke<typeof escapes, []>,
    "=",
    [
      { edit: { offset: 2; length: 2; content: "\\\\" }; whole: true },
      { edit: { offset: 9; length: 0; content: '\\"' }; whole: true },
      { edit: { offset: 4; length: 0; content: "\\n" }; whole: true },
      { edit: { offset: 2; length: 0; content: "é" }; whole: true },
    ]
  >;
}
