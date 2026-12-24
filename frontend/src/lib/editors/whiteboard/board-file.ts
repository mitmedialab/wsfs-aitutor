/**
 * A board's file: how it is laid out, and how it is read fast.
 *
 * One record per line under `"records"`, sorted by id with the document
 * record first (`boardText`, `order`). Read by SCANNING its top two levels
 * (`scan`), or failing that by its one-record-per-line layout (`byLines`),
 * or failing that from the fault-tolerant parse (`shapeOf`) -- each giving
 * the same `Shape`: where every record's text is, and how far that can be
 * relied on. A record's own text is `JSON.parse`'s question, asked only
 * when it changed (`parsesAs`).
 *
 * `TextRecords` (`text-records.ts`) reads and writes through this;
 * `edits.ts` writes records in this order, and `settling.ts` judges what
 * people did at once by where these spans are.
 */
import { type Json, type Problem, type Projection, type Span } from "../../json/parse";

/** What a record must at least be: tldraw's records all have these. */
export type Recordlike = { id: string; typeName: string };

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
  heldIds: string[];
};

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

/** JSON's whitespace, from `lastIndex` on: what the scan and the token writer (`edits.ts`) skip. */
export const WHITESPACE = /[ \t\r\n]*/y;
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
        const match = STRUCTURE.exec(text);
        if (match === null) return undefined;
        const char = match[0];
        if (char === '"') {
          at = match.index;
          if (string() === undefined) return undefined;
          from = at;
          continue;
        }
        from = match.index + 1;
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
    const seenIds = new Set<string>();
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
      if (seenIds.has(key)) return undefined;
      seenIds.add(key);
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
    const recordsObject = object(value);
    if (recordsObject === undefined) return undefined;
    records = { ...recordsObject, sound: true };
    return recordsObject.span;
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
  const seenIds = new Set<string>();
  let sound = true;
  for (let n = open + 1; n < close; n++) {
    const line = lines[n];
    if (line.trim() === "") continue;
    const match = RECORD_LINE.exec(line);
    if (match === null) return undefined;
    const [, quotedKey, value, comma] = match;
    let key: string;
    try {
      key = JSON.parse(quotedKey) as string;
    } catch {
      return undefined;
    }
    const keyOffset = starts[n] + line.indexOf(quotedKey);
    const valueOffset = starts[n] + line.indexOf(value, line.indexOf(quotedKey) + quotedKey.length);
    const last = lines.slice(n + 1, close).every((rest) => rest.trim() === "");
    if ((comma === ",") === last || seenIds.has(key)) {
      sound = false;
      problems.push({
        offset: starts[n],
        length: line.length,
        line: n + 1,
        message: seenIds.has(key) ? `${quotedKey} is here twice` : last ? "there is a comma after the last record" : "a comma is missing",
      });
    }
    seenIds.add(key);
    entries.push({
      key,
      keySpan: { offset: keyOffset, length: quotedKey.length },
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
    const match = /^\s*"schema"\s*:\s*(.*?),?\s*$/.exec(lines[n]);
    if (match === null) continue;
    const keyOffset = starts[n] + lines[n].indexOf('"schema"');
    const valueOffset = starts[n] + lines[n].indexOf(match[1], lines[n].indexOf('"schema"') + 8);
    let intact = true;
    try {
      JSON.parse(match[1]);
    } catch {
      intact = false;
    }
    members.push({
      key: "schema",
      keySpan: { offset: keyOffset, length: 8 },
      value: { offset: valueOffset, length: match[1].length },
      property: { offset: keyOffset, length: valueOffset + match[1].length - keyOffset },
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
export const shapeOf = (projection: Projection): Shape | undefined => {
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

/**
 * The order records are written in: by id, except that the document record
 * comes FIRST. tldraw never removes it, so the first entry is never removed
 * -- which is what lets every removal take the comma BEFORE it
 * (`entryEdits`, in `edits.ts`).
 */
export const FIRST = "document:document";
/** Compares record ids in the order they are written: {@link FIRST}, then by id. */
export const order = (a: string, b: string) =>
  a === b ? 0 : a === FIRST ? -1 : b === FIRST ? 1 : a < b ? -1 : 1;

/** Whether `value` is the record called `id`. */
export const isRecordFor = (id: string, value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (value as Recordlike).id === id &&
  typeof (value as Recordlike).typeName === "string";

/** Whether `raw` is the text of the record called `id`. */
export const parsesAs = (id: string, raw: string) => {
  try {
    return isRecordFor(id, JSON.parse(raw));
  } catch {
    return false;
  }
};

/** How a record starts: `"id": {"id":"id"`. */
const RECORD_START = /"((?:[^"\\]|\\.)*)"\s*:\s*(?=\{\s*"id"\s*:\s*"\1")/g;

/** The ids of the records that start in `text`, whatever became of the rest of them. */
export const idsOfRecordsIn = (text: string): string[] => [...text.matchAll(RECORD_START)].map((match) => match[1]);

/** Where the `{…}` starting at `from` ends, brackets matched outside strings; undefined if they do not match. */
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
 * Every `"id": {…}` in `text` whose brackets match, whatever state the text
 * around it is in: what is left of an edit to a removed record can land
 * against a record, and then neither its line nor the list of records reads.
 */
export const recordsAnywhereIn = (text: string): Span[] => {
  const out: Span[] = [];
  let past = 0;
  for (const match of text.matchAll(RECORD_START)) {
    if (match.index < past) continue;
    const start = match.index + match[0].length;
    const stop = closeOf(text, start);
    if (stop === undefined) continue;
    past = stop;
    out.push({ offset: match.index, length: stop - match.index });
  }
  return out;
};

/** What the text is now, computed once per change to it. */
export type Look = {
  text: string;
  status: Reading["status"];
  shape?: Shape;
  /** Only when the scan failed: the fault-tolerant parse, for its problems. */
  projection?: Projection;
};
