/**
 * The structured view of a JSON file: a pure function of its text.
 *
 * The text is the truth -- one `Y.Text`, edited in Monaco by some people and
 * through the structured editor by others -- and this is how the second kind
 * of person sees it. Every client holding the same text computes the same
 * tree, so nobody needs to agree on anything but the text.
 *
 * NEVER ASSUMED VALID. The shared text is invalid every time somebody is
 * halfway through typing, and sometimes after a merge. The parser is
 * fault-tolerant (`jsonc-parser`), and each problem it reports is pinned to
 * the innermost node that contains it, so that one broken value makes that
 * value read-only rather than the whole file.
 *
 * Writing is `compile.ts`'s; what two people editing at once come to is
 * `settle.ts`'s.
 */
import {
  parseTree,
  printParseErrorCode,
  type Node as Parsed,
  type ParseError,
  type ParseErrorCode as Code,
} from "jsonc-parser";

/**
 * `jsonc-parser`'s error codes, named here: it declares them as a `const
 * enum`, which `verbatimModuleSyntax` will not let a module read. The values
 * are its own (`ParseErrorCode` in its `main.d.ts`).
 */
const ParseErrorCode = {
  InvalidSymbol: 1,
  InvalidNumberFormat: 2,
  PropertyNameExpected: 3,
  ValueExpected: 4,
  ColonExpected: 5,
  CommaExpected: 6,
  CloseBraceExpected: 7,
  CloseBracketExpected: 8,
  EndOfFileExpected: 9,
  InvalidCommentToken: 10,
  UnexpectedEndOfComment: 11,
  UnexpectedEndOfString: 12,
} as const satisfies Record<string, number>;
type ParseErrorCode = Code;

/** How a file's text is read: `jsonc` allows comments and trailing commas, `json` neither. */
export type Dialect = "json" | "jsonc";

/**
 * Which dialect a file is to be EDITED as, from its name -- `undefined` for
 * plain text. Comments are only allowed in `.jsonc`.
 *
 * ASKED FOR BY NAME: `.tree.json` and `.tree.jsonc`. A plain `.json` is text,
 * as it always was. Courses ship data files of megabytes as `.json`, and the
 * structured view is built for a document a person edits by hand, not for a
 * table of fifty thousand rows -- so the view is something a file opts into,
 * never something a data file falls into. Every tool outside this app still
 * reads a `.tree.json` as JSON.
 */
export const dialectOf = (path: string): Dialect | undefined => {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tree.jsonc")) return "jsonc";
  if (lower.endsWith(".tree.json")) return "json";
  return undefined;
};

/** What a value is. */
export type Kind = "object" | "array" | "string" | "number" | "boolean" | "null";

/** Any JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** One step of a path: a key, or an index into a list. */
export type Segment = string | number;

/** A stretch of the text, by character offset. */
export type Span = { offset: number; length: number };

/** One value in the file, where it is, and what may be done to it. */
export type Node = Span & {
  /** `missing` is a property with a key and a colon and nothing after them yet. */
  kind: Kind | "missing";
  /**
   * Where `JSON.parse` would find this value. NOT A UNIQUE NAME: with
   * duplicate keys, every occurrence has the same path. Nodes are told apart
   * by `offset`, which is unique.
   */
  path: Segment[];
  /** For a property's value: its key, and the span of the whole `"key": value`. */
  key?: Span & { name: string };
  property?: Span;
  /** Scalars only. */
  value?: string | number | boolean | null;
  children: Node[];
  /**
   * A parse problem lies in this node's OWN syntax -- not inside one of its
   * children. For a container, that is a missing comma or bracket between its
   * children; for a scalar, the token itself.
   */
  broken: boolean;
  /** No parse problem anywhere inside: the node is safe to edit as a whole. */
  intact: boolean;
  /**
   * When an object has the same key more than once, the last one is what
   * `JSON.parse` keeps (`winning`) and the others are ignored (`shadowed`).
   */
  duplicate?: "shadowed" | "winning";
  /** The parser's own node, for reading values back out. */
  readonly raw: Parsed;
};

/** Where the text does not parse, and why, in the parser's words; `line` counts from 1. */
export type Problem = Span & { message: string; line: number };

/** What {@link project} reads in a text: its tree, as far as it parses, and every problem. */
export type Projection = {
  /** The text it was read from. */
  text: string;
  dialect: Dialect;
  /** Undefined when nothing at all could be read: empty, or no value anywhere. */
  root?: Node;
  problems: Problem[];
};

const optionsFor = (dialect: Dialect) => ({
  disallowComments: dialect === "json",
  allowTrailingComma: dialect === "jsonc",
  allowEmptyContent: false,
});

/**
 * Problems that are about the GAP before a token rather than the token.
 *
 * `[1 2]` reports "comma expected" at the offset of `2`, but nothing is wrong
 * with `2`: the array is missing a comma. Pinning it to the array keeps the
 * `2` editable and says truthfully which syntax is broken.
 */
const BETWEEN = new Set<number>([
  ParseErrorCode.CommaExpected,
  ParseErrorCode.ColonExpected,
  ParseErrorCode.CloseBraceExpected,
  ParseErrorCode.CloseBracketExpected,
  ParseErrorCode.PropertyNameExpected,
  ParseErrorCode.ValueExpected,
]);

const lineOf = (text: string, offset: number) => {
  let line = 1;
  for (let at = 0; at < offset && at < text.length; at++) if (text.charCodeAt(at) === 10) line++;
  return line;
};

const isScalar = (kind: Node["kind"]) => kind !== "object" && kind !== "array";

/** Whether `error` belongs inside `node` rather than to whatever holds it. */
const contains = (text: string, node: Span & { kind: Node["kind"] }, error: ParseError) => {
  const end = node.offset + node.length;
  if (isScalar(node.kind) && !BETWEEN.has(error.error))
    return node.offset <= error.offset && error.offset < end;
  /**
   * A container that was never closed runs to wherever the parser gave up,
   * and the "} expected" it causes is reported exactly there -- at its end,
   * which an interior test would hand to its parent.
   */
  const closer = node.kind === "object" ? "}" : node.kind === "array" ? "]" : undefined;
  const unclosed = closer !== undefined && text[end - 1] !== closer;
  return node.offset < error.offset && (error.offset < end || (unclosed && error.offset === end));
};

const build = (
  raw: Parsed,
  path: Segment[],
  property?: Parsed,
): Node => {
  const keyNode = property?.children?.[0];
  const kind: Node["kind"] = raw.type === "property" ? "missing" : raw.type;
  const node: Node = {
    kind,
    path,
    offset: raw.offset,
    length: raw.length,
    children: [],
    broken: false,
    intact: true,
    raw,
  };
  if (property && keyNode) {
    node.key = { name: String(keyNode.value), offset: keyNode.offset, length: keyNode.length };
    node.property = { offset: property.offset, length: property.length };
  }
  if (isScalar(kind) && kind !== "missing") node.value = raw.value as Node["value"];
  if (raw.type === "object") {
    for (const child of raw.children ?? []) {
      const [key, value] = child.children ?? [];
      if (key === undefined) continue;
      /** A key with no value yet: the property itself stands in, marked missing. */
      node.children.push(build(value ?? child, [...path, String(key.value)], child));
    }
    markDuplicates(node.children);
  } else if (raw.type === "array") {
    (raw.children ?? []).forEach((child, index) => node.children.push(build(child, [...path, index])));
  }
  return node;
};

const markDuplicates = (properties: Node[]) => {
  const last = new Map<string, Node>();
  const counts = new Map<string, number>();
  for (const property of properties) {
    const name = property.key!.name;
    last.set(name, property);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const property of properties) {
    const name = property.key!.name;
    if (counts.get(name)! < 2) continue;
    property.duplicate = last.get(name) === property ? "winning" : "shadowed";
  }
};

/** Pin one problem to the innermost node it falls inside. */
const pin = (text: string, node: Node, error: ParseError): boolean => {
  /**
   * A property is its whole `"key": value`, so a missing colon between the
   * two is this node's problem; its interior is what counts, like a container's.
   */
  const inProperty =
    node.property !== undefined &&
    node.property.offset < error.offset &&
    error.offset < node.property.offset + node.property.length;
  const claims = inProperty || contains(text, node, error);
  if (!claims) return false;
  for (const child of node.children) if (pin(text, child, error)) return true;
  node.broken = true;
  return true;
};

const settle = (node: Node): boolean => {
  let intact = !node.broken;
  for (const child of node.children) intact = settle(child) && intact;
  if (node.kind === "missing") {
    node.broken = true;
    intact = false;
  }
  node.intact = intact;
  return intact;
};

/**
 * The tree a structured editor shows for `text`.
 *
 * One change is read by several in turn -- the document, its view, its
 * settling -- so the last text read is kept with what it read as, and the
 * same text again is not parsed again. Which is why a projection, and every
 * node in it, is only ever read: nobody's change to one may show in another's.
 */
export const project = (text: string, dialect: Dialect = "json"): Projection => {
  if (last?.text === text && last.dialect === dialect) return last;
  last = parse(text, dialect);
  if (UNDER_TEST) freeze(last);
  return last;
};
let last: Projection | undefined;

/**
 * Under test, every projection is frozen: code that changes one throws
 * there, in the tests, rather than reaching whoever reads the same text next.
 */
const UNDER_TEST = typeof process !== "undefined" && process.env?.VITEST !== undefined;
const freeze = (projection: Projection) => {
  for (const node of walk(projection.root)) {
    for (const part of [node.children, node.path, node.key, node.property]) if (part) Object.freeze(part);
    Object.freeze(node);
  }
  for (const problem of projection.problems) Object.freeze(problem);
  Object.freeze(projection.problems);
  Object.freeze(projection);
};

const parse = (text: string, dialect: Dialect): Projection => {
  const errors: ParseError[] = [];
  const parsedTree = parseTree(text, errors, optionsFor(dialect));
  const problems = errors.map((error) => ({
    offset: error.offset,
    length: error.length,
    line: lineOf(text, error.offset),
    message: describe(error.error),
  }));
  if (parsedTree === undefined) return { text, dialect, problems };
  const root = build(parsedTree, []);
  for (const error of errors) {
    /**
     * A problem outside the root value -- trailing junk, or a second value
     * after the first -- belongs to the root, since that is the syntax that
     * would have to change to fix it.
     */
    if (!pin(text, root, error)) root.broken = true;
  }
  settle(root);
  return { text, dialect, root, problems };
};

const MESSAGES: Partial<Record<number, string>> = {
  [ParseErrorCode.CommaExpected]: "a comma is missing",
  [ParseErrorCode.ColonExpected]: "a colon is missing",
  [ParseErrorCode.CloseBraceExpected]: "a closing } is missing",
  [ParseErrorCode.CloseBracketExpected]: "a closing ] is missing",
  [ParseErrorCode.PropertyNameExpected]: "a key is expected",
  [ParseErrorCode.ValueExpected]: "a value is expected",
  [ParseErrorCode.InvalidSymbol]: "something here is not JSON",
  [ParseErrorCode.InvalidNumberFormat]: "this number is not written the JSON way",
  [ParseErrorCode.UnexpectedEndOfString]: "a string is not closed",
  [ParseErrorCode.UnexpectedEndOfComment]: "a comment is not closed",
  [ParseErrorCode.InvalidCommentToken]: "comments are not allowed in .json files",
  [ParseErrorCode.EndOfFileExpected]: "there is something after the end",
};

const describe = (code: ParseErrorCode) => MESSAGES[code] ?? printParseErrorCode(code);

/** Every node, depth first, parents before children. */
export function* walk(node: Node | undefined): Generator<Node> {
  // Each node before its children, in order -- off a stack: a generator nested per level would cost every node its depth.
  const stack = node === undefined ? [] : [node];
  while (stack.length > 0) {
    const next = stack.pop()!;
    yield next;
    for (let n = next.children.length - 1; n >= 0; n--) stack.push(next.children[n]);
  }
}

/** The node whose value starts at `offset`. Offsets are unique; paths are not. */
export const at = (projection: Projection, offset: number): Node | undefined => {
  for (const node of walk(projection.root)) if (node.offset === offset) return node;
  return undefined;
};

/** The innermost node whose value (or, for a property, whose `"key": value`) holds `offset`. */
export const around = (projection: Projection, offset: number): Node | undefined => {
  let match: Node | undefined;
  for (const node of walk(projection.root)) {
    const span = node.property ?? node;
    if (span.offset <= offset && offset < span.offset + span.length) match = node;
  }
  return match;
};

/** The node holding `node`, if any. */
export const parentOf = (projection: Projection, node: Node): Node | undefined => {
  for (const candidate of walk(projection.root))
    if (candidate.children.includes(node)) return candidate;
  return undefined;
};

/** The JSON value a node holds, as `JSON.parse` would read it (last duplicate wins). */
export const valueOf = (node: Node): Json | undefined => {
  if (node.kind === "missing") return undefined;
  if (isScalar(node.kind)) return node.value as Json;
  if (node.kind === "array") return node.children.map((child) => valueOf(child) ?? null);
  const object: Record<string, Json> = {};
  for (const child of node.children) {
    const value = valueOf(child);
    if (value !== undefined) object[child.key!.name] = value;
  }
  return object;
};

/** How a file is laid out, for what an edit inserts: see {@link formatOf}. */
export type Format = { insertSpaces: boolean; tabSize: number; eol: string };

/**
 * How this file is indented, so that what a structured edit inserts looks
 * like what was already there rather than like somebody else's editor.
 *
 * Tabs if any line is indented with one; otherwise the smallest step between
 * the indentation of consecutive lines. Two spaces when there is nothing to
 * go on, which is what a one-line file gets.
 */
export const formatOf = (text: string): Format => {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let step = 0;
  let previous = 0;
  for (const line of lines) {
    const lead = /^[ \t]*/.exec(line)![0];
    if (line.trim() === "") continue;
    if (lead.includes("\t")) return { insertSpaces: false, tabSize: 1, eol };
    const width = lead.length;
    const difference = Math.abs(width - previous);
    if (difference > 0 && (step === 0 || difference < step)) step = difference;
    previous = width;
  }
  return { insertSpaces: true, tabSize: step || 2, eol };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`).
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { fuzz, outline, problemsOf, valueAt } from "./parse.harness";

declare namespace project {
  /**
   * Each problem is pinned to the innermost syntax that has to change to fix
   * it (`!`); what contains it is marked not intact (`~`); everything else
   * stays editable. A missing comma is the CONTAINER's problem, not the
   * value after it.
   */
  export type Outline = Table<
    typeof outline,
    [
      [args: [text: '{"a": 1, "b": [1, 2]}'], expected: ["$:object", "$.a:number", "$.b:array", "$.b.0:number", "$.b.1:number"]],
      [args: [text: '{"a": 1 "b": 2}'], expected: ["$:object!", "$.a:number", "$.b:number"]],
      [args: [text: "[1 2]"], expected: ["$:array!", "$.0:number", "$.1:number"]],
      /** an unclosed object is the one that is broken, not the file around it */
      [args: [text: '{"a": {"x": 1'], expected: ["$:object~", "$.a:object!", "$.a.x:number"]],
      /** a key with nothing after it yet is shown, as missing, and is not editable */
      [args: [text: '{"a": , "b": 2}'], expected: ["$:object!", "$.a:missing!", "$.b:number"]],
      /** `JSON.parse` keeps the last of a duplicated key */
      [args: [text: '{"a": 1, "a": 2}'], expected: ["$:object", "$.a:number(shadowed)", "$.a:number(winning)"]],
      [args: [text: '{"a": 1, // hi\n "b": 2}'], expected: ["$:object!", "$.a:number", "$.b:number"]],
      /** comments are free in `.jsonc` */
      [args: [text: '{"a": 1, // hi\n "b": 2}', dialect: "jsonc"], expected: ["$:object", "$.a:number", "$.b:number"]],
      [args: [text: ""], expected: []],
    ]
  >;

  /** problems say where, in words a student can act on */
  export type Problems = Table<
    typeof problemsOf,
    [
      [args: [text: '{\n  "a": 1\n  "b": tru\n}'], expected: ["line 3: a comma is missing", "line 3: something here is not JSON", "line 4: a value is expected"]],
      [args: [text: '{"a": 1 // no\n}'], expected: ["line 1: comments are not allowed in .json files"]],
    ]
  >;

  /**
   * Every prefix and a few hundred corruptions of three files: the read path
   * never throws, and every node it calls intact reparses on its own to the
   * value the tree says it holds -- which is what makes "intact" safe to edit.
   */
  export type FuzzedTexts = Expect<Invoke<typeof fuzz, []>, "=", { checked: true; exceptions: 0; wrong: 0 }>;
}

declare namespace valueOf {
  export type LastDuplicateWins = Expect<Invoke<typeof valueAt, [text: '{"a": 1, "a": 2}']>, "=", { a: 2 }>;
}

declare namespace formatOf {
  /** inserts follow the file: four spaces, tabs, CRLF -- and two spaces when there is nothing to go on */
  export type Cases = Table<
    typeof formatOf,
    [
      [args: [text: '{\n    "a": {\n        "b": 1\n    }\n}'], expected: { insertSpaces: true; tabSize: 4; eol: "\n" }],
      [args: [text: '{\n\t"a": 1\n}'], expected: { insertSpaces: false; tabSize: 1; eol: "\n" }],
      [args: [text: '{\r\n  "a": 1\r\n}'], expected: { insertSpaces: true; tabSize: 2; eol: "\r\n" }],
      [args: [text: '{"a":1}'], expected: { insertSpaces: true; tabSize: 2; eol: "\n" }],
    ]
  >;
}

declare namespace dialectOf {
  export type Cases = Table<
    typeof dialectOf,
    [
      [args: [path: "notes/config.tree.json"], expected: "json"],
      [args: [path: "SETTINGS.TREE.JSONC"], expected: "jsonc"],
      /** a plain `.json` is text, as on `main`: data files are often megabytes */
      [args: [path: "data/large_1.json"], expected: undefined],
      [args: [path: "settings.jsonc"], expected: undefined],
      [args: [path: "tree.json"], expected: undefined],
      [args: [path: "main.py"], expected: undefined],
    ]
  >;
}
