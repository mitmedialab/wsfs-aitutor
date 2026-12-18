/**
 * Structured actions, compiled into the text edits that carry them out.
 *
 * The structured editor never holds a tree of its own to edit. Each thing a
 * person does in it -- change a value, add a key, remove an item -- becomes
 * the smallest edit to the TEXT that does it, and the text is what is shared.
 * Everything else about the file (comments, key order, the indentation
 * somebody chose) is left exactly as it was, because nothing else is touched.
 *
 * WHOLE TOKENS. A changed value deletes the old token and inserts the new one,
 * rather than editing the characters that differ. Two people changing the
 * same value at once then leave two whole tokens side by side, which either
 * breaks the syntax visibly or is caught as a conflict (`conflictsIn`, `shared.ts`) --
 * instead of splicing digits into a number nobody wrote.
 *
 * TRIED BEFORE IT IS WRITTEN. Every edit is applied to a copy of the text and
 * the copy reparsed: if it has more problems than before, or does not say
 * what the action meant, the action is refused and nothing is written. That
 * is the whole of "a structured user cannot author invalid JSON", and it
 * holds however broken the rest of the file is.
 */
import {
  at,
  formatOf,
  parentOf,
  project,
  valueOf,
  type Dialect,
  type Format,
  type Json,
  type Node,
  type Projection,
  type Segment,
} from "./parse";

/** Replace `length` characters at `offset` with `content`. */
export type Edit = { offset: number; length: number; content: string };

/**
 * What a person can do in the structured editor.
 *
 * Nodes are named by the OFFSET their value starts at, which is unique where
 * a path is not (duplicate keys share one), and by the path and kind they had
 * when the person saw them -- so an action aimed at a value that has since
 * moved or changed is refused rather than landing somewhere else.
 */
export type Action =
  | { op: "set"; target: Target; value: Json }
  | { op: "remove"; target: Target }
  | { op: "rename"; target: Target; name: string }
  | { op: "add"; target: Target; key: string; value: Json }
  | { op: "insert"; target: Target; index: number; value: Json }
  | { op: "dedupe"; target: Target };

/** A node as the person saw it. */
export type Target = { offset: number; path: Segment[]; kind: Node["kind"] };

/** A node as an action names it: where it is, and what it was. */
export const targetOf = (node: Node): Target => ({
  offset: node.offset,
  path: node.path,
  kind: node.kind,
});

/** An action as text edits, and the text they make; or why it cannot be done. */
export type Compilation =
  | { ok: true; edits: Edit[]; after: string }
  | { ok: false; why: string };

const refuse = (why: string): Compilation => ({ ok: false, why });

/** `text` with `edits` applied, back to front so that offsets stay true. */
export const applyEdits = (text: string, edits: Edit[]): string => {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.offset - a.offset))
    out = out.slice(0, edit.offset) + edit.content + out.slice(edit.offset + edit.length);
  return out;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const samePath = (a: Segment[], b: Segment[]) =>
  a.length === b.length && a.every((segment, index) => segment === b[index]);

/** The indentation of the line `offset` is on. */
const indentAt = (text: string, offset: number) => {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(start))![0];
};

/** `value` as text, indented to sit at `offset` in a file formatted like `format`. */
export const render = (value: Json, text: string, offset: number, format: Format) => {
  const unit = format.insertSpaces ? " ".repeat(format.tabSize) : "\t";
  const isEmpty =
    (Array.isArray(value) && value.length === 0) ||
    (value !== null && typeof value === "object" && Object.keys(value).length === 0);
  if (isEmpty || value === null || typeof value !== "object") return JSON.stringify(value);
  const base = indentAt(text, offset);
  return JSON.stringify(value, null, unit)
    .replace(FLAT, (list) => `[${list.slice(1, -1).trim().split(/,\s*/).join(", ")}]`)
    .split("\n")
    .join(format.eol + base);
};

/**
 * A list of numbers, booleans and nulls, spread one to a line by
 * `JSON.stringify` -- written on ONE line instead, as `layout` writes them: a
 * point `[3, 5]`, a beat's steps. Not only for reading. Spread over lines,
 * each number is a token of its own line, and two people setting the same
 * list at once settle element by element into a list neither of them wrote
 * -- a point with one person's column and the other's row. On one line the
 * two lists sit side by side whole, and one of them is kept. (Strings are
 * left alone: a string never holds a raw newline, so the match never starts
 * inside one, but a list of lines is better read a line at a time.)
 */
const SCALAR = String.raw`(?:-?\d[\d.eE+-]*|true|false|null)`;
const FLAT = new RegExp(String.raw`\[\n\s*${SCALAR}(?:,\n\s*${SCALAR})*\n\s*\]`, "g");

/**
 * The span removing `node` takes, comma and whitespace included, so that what
 * is left is still a list of things separated by commas.
 *
 * THE COMMA AFTER IT, or before it when it is last. Which comma an entry
 * takes decides what concurrent edits merge to -- the merge deletes the
 * union of what everybody deleted, and keeps everything anybody inserted --
 * and this was chosen by measuring every pair of concurrent actions on a
 * sample file (see `shared.harness.ts`, and the design document). Taking the
 * comma BEFORE breaks the file less often (removing the last two entries at
 * once leaves a dangling comma under this rule), but it lets a value changed
 * while somebody removes its entry merge silently into its neighbor --
 * `[1, 2, 3]` to `[17, 3]` -- in a way no structure can tell from a person
 * deleting `, ` on purpose. A broken file is seen and fixed; a wrong number
 * is not, so this is the rule.
 *
 * Only child: just the value, and the whitespace around it if there is
 * nothing else between the brackets -- a comment there stays, since it is
 * not this edit's to remove.
 */
const removal = (text: string, container: Node, node: Node): Edit => {
  const siblings = container.children;
  const index = siblings.indexOf(node);
  const span = (one: Node) => one.property ?? one;
  const mine = span(node);
  const previous = siblings[index - 1];
  const next = siblings[index + 1];
  if (next !== undefined) {
    const start = mine.offset;
    return { offset: start, length: span(next).offset - start, content: "" };
  }
  if (previous !== undefined) {
    const start = span(previous).offset + span(previous).length;
    return { offset: start, length: mine.offset + mine.length - start, content: "" };
  }
  const inside = { offset: container.offset + 1, length: container.length - 2 };
  const between = text.slice(inside.offset, inside.offset + inside.length);
  if (between.trim() === text.slice(mine.offset, mine.offset + mine.length).trim())
    return { ...inside, content: "" };
  return { offset: mine.offset, length: mine.length, content: "" };
};

/**
 * One new item or property, inserted where it goes and nowhere else.
 *
 * NOT `jsonc-parser`'s `modify`, which reformats the whole container it adds
 * to -- turning `["a", "b"]` into five lines, and replacing text other people
 * may be typing in at that moment. This copies the separators the container
 * already uses (`, ` or a comma, a newline and an indent; `": "` or `":"`),
 * so the file looks as if whoever wrote it had typed the new entry too.
 */
const insertion = (
  text: string,
  container: Node,
  index: number,
  key: string | undefined,
  value: Json,
  format: Format,
): Edit => {
  const children = container.children;
  const span = (one: Node) => one.property ?? one;
  const end = (one: Node) => span(one).offset + span(one).length;

  /** Between two entries: copied from the first gap, or guessed from the layout. */
  const separator = (() => {
    if (children.length >= 2) return text.slice(end(children[0]), span(children[1]).offset);
    const opening = container.offset + 1;
    const first = children[0];
    const lead = first ? text.slice(opening, span(first).offset) : "";
    if (lead.includes("\n")) return "," + format.eol + lead.slice(lead.lastIndexOf("\n") + 1);
    return ", ";
  })();
  const colon = (() => {
    const one = children.find((child) => child.key !== undefined && child.kind !== "missing");
    if (one === undefined) return ": ";
    return text.slice(one.key!.offset + one.key!.length, one.offset);
  })();

  const entryAt = (offset: number) => {
    const renderedValue = render(value, text, offset, format);
    return key === undefined ? renderedValue : JSON.stringify(key) + colon + renderedValue;
  };

  if (children.length === 0) {
    const offset = container.offset + 1;
    const inner = text.slice(offset, container.offset + container.length - 1);
    if (!inner.includes("\n")) return { offset, length: 0, content: entryAt(offset) };
    /** Spread over lines already, so the first entry gets a line of its own. */
    const indent = indentAt(text, container.offset) + (format.insertSpaces ? " ".repeat(format.tabSize) : "\t");
    const renderedValue = render(value, text, container.offset, format).split(format.eol).join(format.eol + (format.insertSpaces ? " ".repeat(format.tabSize) : "\t"));
    const entry = key === undefined ? renderedValue : JSON.stringify(key) + colon + renderedValue;
    return { offset, length: 0, content: format.eol + indent + entry };
  }
  if (index < children.length) {
    const before = span(children[index]).offset;
    return { offset: before, length: 0, content: entryAt(before) + separator };
  }
  const last = children[children.length - 1];
  return { offset: end(last), length: 0, content: separator + entryAt(span(last).offset) };
};

/** The node an action is aimed at, if it is still what the person saw. */
const find = (projection: Projection, target: Target): Node | undefined => {
  const node = at(projection, target.offset);
  if (node === undefined || node.kind !== target.kind || !samePath(node.path, target.path))
    return undefined;
  return node;
};

const STALE = "the file changed under you -- try again";

/** The edits that would carry out `action` on `text`, or why there are none. */
export const compile = (text: string, action: Action, dialect: Dialect = "json"): Compilation => {
  const before = project(text, dialect);
  const format = formatOf(text);
  const node = find(before, action.target);
  if (node === undefined) return refuse(STALE);

  const proposal = draft(text, before, node, action, format);
  if (!proposal.ok) return proposal;
  const after = applyEdits(text, proposal.edits);
  const projectionAfter = project(after, dialect);
  if (projectionAfter.problems.length > before.problems.length)
    return refuse("that would leave the file with a problem in it");
  if (!says(before, projectionAfter, node, action)) return refuse("that did not do what it should have");
  return { ok: true, edits: proposal.edits, after };
};

type Draft = { ok: true; edits: Edit[] } | { ok: false; why: string };

const draft = (
  text: string,
  projection: Projection,
  node: Node,
  action: Action,
  format: Format,
): Draft => {
  switch (action.op) {
    case "set": {
      if (!node.intact && node.kind !== "missing") return refuse("this part is being edited as text");
      if (node.kind === "missing") return refuse("this part is being edited as text");
      if (same(valueOf(node), action.value)) return refuse("that is its value already");
      return {
        ok: true,
        edits: [
          {
            offset: node.offset,
            length: node.length,
            content: render(action.value, text, node.offset, format),
          },
        ],
      };
    }
    case "rename": {
      if (node.key === undefined) return refuse("only a key can be renamed");
      const container = parentOf(projection, node);
      if (container?.children.some((one) => one !== node && one.key?.name === action.name))
        return refuse(`there is already a key called ${JSON.stringify(action.name)}`);
      if (node.key.name === action.name) return refuse("that is its name already");
      return {
        ok: true,
        edits: [{ offset: node.key.offset, length: node.key.length, content: JSON.stringify(action.name) }],
      };
    }
    case "remove": {
      const container = parentOf(projection, node);
      if (container === undefined) return refuse("the whole file cannot be removed");
      if (container.broken) return refuse("this part is being edited as text");
      return { ok: true, edits: [removal(text, container, node)] };
    }
    case "add": {
      if (node.kind !== "object") return refuse("keys can only be added to an object");
      if (node.broken) return refuse("this part is being edited as text");
      if (node.children.some((child) => child.key?.name === action.key))
        return refuse(`there is already a key called ${JSON.stringify(action.key)}`);
      return { ok: true, edits: [insertion(text, node, node.children.length, action.key, action.value, format)] };
    }
    case "insert": {
      if (node.kind !== "array") return refuse("items can only be added to a list");
      if (node.broken) return refuse("this part is being edited as text");
      if (action.index < 0 || action.index > node.children.length)
        return refuse("there is no such place in the list");
      return { ok: true, edits: [insertion(text, node, action.index, undefined, action.value, format)] };
    }
    case "dedupe": {
      if (node.duplicate !== "winning") return refuse("this key is not duplicated");
      /**
       * One at a time, reparsing between, because each removal moves the
       * offsets of the ones after it -- and then as ONE edit, the difference
       * between the start and the end, so it undoes as one step.
       */
      let current = text;
      for (;;) {
        const now = project(current, projection.dialect);
        const winner = at(now, node.offset - (text.length - current.length));
        const container = winner && parentOf(now, winner);
        const shadowedChild = container?.children.find(
          (child) => child.duplicate === "shadowed" && child.key?.name === node.key?.name,
        );
        if (container === undefined || shadowedChild === undefined) break;
        if (container.broken) return refuse("this part is being edited as text");
        current = applyEdits(current, [removal(current, container, shadowedChild)]);
      }
      return { ok: true, edits: [characterEdit(0, text, current)] };
    }
  }
};

/**
 * The one edit taking `before` (at `offset`) to `after`: what is common at
 * either end is left alone. A typed character is an insertion of it alone.
 */
export const characterEdit = (offset: number, before: string, after: string): Edit => {
  let head = 0;
  const most = Math.min(before.length, after.length);
  while (head < most && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { offset: offset + head, length: before.length - head - tail, content: after.slice(head, after.length - tail) };
};

/**
 * Where JSON text has escapes, as [start, end) spans: `\n`, `\"`, `\u00e9`.
 * Read with string state, so a backslash outside a string is not one.
 */
const escapesIn = (text: string): [number, number][] => {
  const spans: [number, number][] = [];
  let inString = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (!inString) {
      if (char === '"') inString = true;
      continue;
    }
    if (char === '"') inString = false;
    else if (char === "\\") {
      const length = text[at + 1] === "u" ? 6 : 2;
      spans.push([at, Math.min(text.length, at + length)]);
      at += length - 1;
    }
  }
  return spans;
};

/**
 * `characterEdit` for JSON TEXT: the characters that changed, widened so
 * the edit neither starts nor ends inside an escape. Two quotes typed into
 * a string are `\"…\"`, and a plain diff of the escaped text can begin
 * between the backslash and its quote -- an edit that, merged with
 * somebody else's, leaves a backslash escaping nothing, and the file broken.
 */
export const jsonTextEdit = (offset: number, before: string, after: string): Edit => {
  // No escapes on either side, nothing to split: most typing.
  if (!before.includes("\\") && !after.includes("\\")) return characterEdit(offset, before, after);
  const plain = characterEdit(0, before, after);
  let head = plain.offset;
  let beforeEnd = plain.offset + plain.length;
  let afterEnd = plain.offset + plain.content.length;
  const inside = (spans: [number, number][], at: number) => spans.find(([from, to]) => from < at && at < to);
  const [was, now] = [escapesIn(before), escapesIn(after)];
  for (const spans of [was, now]) {
    const start = inside(spans, head);
    if (start) head = start[0];
  }
  // The end, counted from the back: the same in both texts, since what follows it is.
  let tail = before.length - beforeEnd;
  for (let hasChanged = true; hasChanged; ) {
    hasChanged = false;
    for (const [spans, text] of [[was, before], [now, after]] as const) {
      const end = inside(spans, text.length - tail);
      if (end) {
        tail = text.length - end[1];
        hasChanged = true;
      }
    }
  }
  beforeEnd = Math.max(head, before.length - tail);
  afterEnd = Math.max(head, after.length - tail);
  return { offset: offset + head, length: beforeEnd - head, content: after.slice(head, afterEnd) };
};

/** Whether the reparsed text says what `action` meant it to. */
const says = (before: Projection, after: Projection, node: Node, action: Action): boolean => {
  switch (action.op) {
    case "set": {
      const changedNode = at(after, node.offset);
      return changedNode !== undefined && same(valueOf(changedNode), action.value);
    }
    case "rename": {
      const renamedNode = at(after, node.offset + JSON.stringify(action.name).length - node.key!.length);
      return renamedNode?.key?.name === action.name;
    }
    case "remove": {
      const container = parentOf(before, node)!;
      const now = at(after, container.offset);
      return now !== undefined && now.children.length === container.children.length - 1;
    }
    case "dedupe": {
      const container = parentOf(before, node)!;
      const now = at(after, container.offset);
      const name = node.key!.name;
      return (
        now !== undefined &&
        now.children.filter((child) => child.key?.name === name).length === 1 &&
        same(valueOf(now.children.find((child) => child.key?.name === name)!), valueOf(node))
      );
    }
    case "add": {
      const container = at(after, node.offset);
      const addedNode = container?.children.find((child) => child.key?.name === action.key);
      return addedNode !== undefined && same(valueOf(addedNode), action.value);
    }
    case "insert": {
      const container = at(after, node.offset);
      const addedNode = container?.children[action.index];
      return (
        addedNode !== undefined &&
        container!.children.length === node.children.length + 1 &&
        same(valueOf(addedNode), action.value)
      );
    }
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { applyAt, stale, wholeToken } from "./compile.harness";

declare namespace compile {
  /**
   * Each action is the smallest edit that does it, in the file's own style:
   * four-space indents stay four, a one-line list stays on one line, and a
   * comment nobody touched stays where it was.
   */
  export type Edits = Table<
    typeof applyAt,
    [
      [args: [text: '{\n    "name": "x",\n    "tags": ["a", "b"],\n    "n": 10\n}', path: ["n"], action: { op: "set"; value: 20 }], expected: '{\n    "name": "x",\n    "tags": ["a", "b"],\n    "n": 20\n}'],
      /** a structured value is laid out at the depth it lands at */
      [args: [text: '{\n    "n": 10\n}', path: ["n"], action: { op: "set"; value: { deep: [1, 2] } }], expected: '{\n    "n": {\n        "deep": [1, 2]\n    }\n}'],
      [args: [text: '{\n    "name": "x",\n    "n": 10\n}', path: ["name"], action: { op: "remove" }], expected: '{\n    "n": 10\n}'],
      [args: [text: '{\n    "name": "x",\n    "n": 10\n}', path: ["n"], action: { op: "remove" }], expected: '{\n    "name": "x"\n}'],
      [args: [text: '{"a": {"only": 1}}', path: ["a", "only"], action: { op: "remove" }], expected: '{"a": {}}'],
      [args: [text: '{"name": "x"}', path: ["name"], action: { op: "rename"; name: "title" }], expected: '{"title": "x"}'],
      [args: [text: '{\n    "n": 10\n}', path: [], action: { op: "add"; key: "added"; value: true }], expected: '{\n    "n": 10,\n    "added": true\n}'],
      [args: [text: '{"a": {}}', path: ["a"], action: { op: "add"; key: "k"; value: "v" }], expected: '{"a": {"k": "v"}}'],
      /** an empty object already spread over lines gets its first key on a line of its own */
      [args: [text: '{\n  "a": {\n  }\n}', path: ["a"], action: { op: "add"; key: "k"; value: "v" }], expected: '{\n  "a": {\n    "k": "v"\n  }\n}'],
      [args: [text: '{\n\t"a": 1\n}', path: [], action: { op: "add"; key: "k"; value: [1] }], expected: '{\n\t"a": 1,\n\t"k": [1]\n}'],
      /** NOT reformatted: `modify` from jsonc-parser would rewrite the whole list over five lines */
      [args: [text: '{"tags": ["a", "b"]}', path: ["tags"], action: { op: "insert"; index: 1; value: "c" }], expected: '{"tags": ["a", "c", "b"]}'],
      [args: [text: '{"tags": ["a", "b"]}', path: ["tags"], action: { op: "insert"; index: 2; value: "c" }], expected: '{"tags": ["a", "b", "c"]}'],
      [args: [text: '{"a": []}', path: ["a"], action: { op: "insert"; index: 0; value: 1 }], expected: '{"a": [1]}'],
      /** only the effective duplicate can clear the others away */
      [args: [text: '{"a": 1, "b": 0, "a": 2, "a": 3}', path: ["a"], action: { op: "dedupe" }, which: 2], expected: '{"b": 0, "a": 3}'],
      /** a duplicated key is edited where `JSON.parse` reads it: the last one */
      [args: [text: '{"a": 1, "a": 2}', path: ["a"], action: { op: "set"; value: 5 }, which: 1], expected: '{"a": 1, "a": 5}'],
      /** a problem elsewhere does not stop an edit that adds none */
      [args: [text: '{"a": 1 "b": 2}', path: ["b"], action: { op: "set"; value: 5 }], expected: '{"a": 1 "b": 5}'],
      [args: [text: '{\n  // why\n  "a": 1\n}', path: ["a"], action: { op: "set"; value: 2 }, which: 0, dialect: "jsonc"], expected: '{\n  // why\n  "a": 2\n}'],
    ]
  >;

  /** what cannot be done is refused with a reason, and writes nothing */
  export type Refusals = Table<
    typeof applyAt,
    [
      [args: [text: '{"name": "x", "n": 1}', path: ["name"], action: { op: "rename"; name: "n" }], expected: 'refused: there is already a key called "n"'],
      [args: [text: '{"n": 1}', path: [], action: { op: "add"; key: "n"; value: true }], expected: 'refused: there is already a key called "n"'],
      [args: [text: '{"tags": []}', path: ["tags"], action: { op: "insert"; index: 5; value: 1 }], expected: "refused: there is no such place in the list"],
      [args: [text: '{"a": 1, "a": 2}', path: ["a"], action: { op: "dedupe" }, which: 0], expected: "refused: this key is not duplicated"],
      /** the syntax being added to is itself broken: being edited as text */
      [args: [text: '{"a": 1 "b": 2}', path: [], action: { op: "add"; key: "c"; value: 1 }], expected: "refused: this part is being edited as text"],
      [args: [text: '{"a": , "b": 2}', path: ["a"], action: { op: "set"; value: 1 }], expected: "refused: this part is being edited as text"],
      [args: [text: '{"a": 1}', path: [], action: { op: "remove" }], expected: "refused: the whole file cannot be removed"],
    ]
  >;

  /** aimed at a value that has since moved: refused, not misapplied */
  export type Stale = Expect<Invoke<typeof stale, []>, "=", "refused: the file changed under you -- try again">;

  /** WHOLE TOKENS: 10 to 19 replaces "10", not just the "0" -- see `conflicts` in shared.ts */
  export type WholeToken = Expect<Invoke<typeof wholeToken, []>, "=", [{ offset: 6; length: 2; content: "19" }]>;
}
