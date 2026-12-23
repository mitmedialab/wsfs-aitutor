/**
 * A board changed by path, as every other document is (`DocEdit`).
 *
 * To the tutor a board is a document like a deck of cards: JSON it reads, and
 * changes with the same five operations. Its JSON is the list of its items
 * (`summarize` in `operations.ts`), not its file's text, which is tldraw's
 * records. So an edit is worked out here on the items as they were read, and
 * comes out as a change to one item, which `operations.ts` makes in the
 * editor.
 *
 * AN ITEM IS NAMED BY ITS ID, `items[shape:a1].latex`, never by its number:
 * the items are listed by where they are on the board, so moving one
 * renumbers the others.
 */
import type { DocEdit } from "../../json/document";
import { parsePath, pathText } from "../../json/paths";
import type { Json, Segment } from "../../json/parse";
import type { Item } from "./operations";

/** An item as `summarize` lists it. */
type Listed = Record<string, unknown>;

/** What an edit comes to: a new item, some of one item's fields, or one item fewer. */
export type BoardChange =
  | { op: "add"; item: Item }
  | { op: "change"; id: string; fields: Listed }
  | { op: "remove"; id: string };

/** What each type of item the tutor can add says, beside where it is and its color. */
const FIELDS: Record<string, string[]> = {
  math: ["latex"],
  note: ["text"],
  text: ["text"],
  rect: ["text"],
  ellipse: ["text"],
  arrow: ["from", "to", "text"],
  steps: ["steps"],
  numberline: ["min", "max", "step", "variable", "points", "intervals"],
  desmos: ["title", "expressions", "viewport"],
  image: ["image", "caption"],
};
const PLACE = ["x", "y", "w", "h"];
const EVERY_ITEM_HAS = [...PLACE, "color"];

const isObject = (value: unknown): value is { [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string";
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
/** An end of an interval: a number, or none, when it goes on for ever. */
const isEnd = (value: unknown) => value === undefined || value === null || isNumber(value);
/** A list whose every item is an object that `reads`. */
const listOf = (reads: (one: Listed) => boolean) => (value: unknown) =>
  Array.isArray(value) && value.every((one) => isObject(one) && reads(one));

/** What a field must be. A wrong one inside a list would be stored as it is, and show as nothing. */
const MUST_BE: Record<string, [says: string, reads: (value: unknown) => boolean]> = {
  ...Object.fromEntries(["text", "latex", "title", "caption", "color", "variable"].map((name) => [name, ["text", isText]])),
  ...Object.fromEntries([...PLACE, "min", "max", "step"].map((name) => [name, ["a number", isNumber]])),
  steps: ["a list of lines, each with its latex", listOf((one) => isText(one.latex) && isText(one.why ?? ""))],
  points: ["a list of points, each with x, a number", listOf((one) => isNumber(one.x))],
  intervals: ["a list of intervals, from and to numbers or null", listOf((one) => isEnd(one.from) && isEnd(one.to))],
  expressions: ["a list of expressions, each with its latex", listOf((one) => isText(one.latex ?? ""))],
};

/** `fields`, when each is what it must be. Throws, naming the first that is not. */
const wellFormed = <T extends Listed>(fields: T): T => {
  for (const [name, value] of Object.entries(fields)) {
    const [says, reads] = (Object.hasOwn(MUST_BE, name) && MUST_BE[name]) || ["", () => true];
    if (!reads(value)) throw new Error(`${name} must be ${says}`);
  }
  return fields;
};

/** `fields`, when an item of `type` has them all to change. Throws, naming the ones it has not. */
const changeable = (type: unknown, fields: Listed): Listed => {
  const has = [...EVERY_ITEM_HAS, ...(FIELDS[String(type)] ?? ["text"])];
  const wrong = Object.keys(fields).filter((name) => !has.includes(name) || name === "from" || name === "to" || name === "image");
  if (wrong.length > 0) throw new Error(`the ${wrong.join(" and ")} of a ${type} item cannot be changed`);
  return wellFormed(fields);
};

/** What `holder` has of its own at `key`: never what every object has (`__proto__`), which an edit would change for the whole page. */
const own = (holder: any, key: Segment) => (Object.hasOwn(holder, key) ? holder[key] : undefined);

/** `item` with `edit` made at `path` inside it. Throws, saying why, when there is no such place. */
const editCopy = (item: Listed, path: Segment[], edit: DocEdit): Listed => {
  const root = { item: structuredClone(item) };
  let holder: any = root;
  let key: Segment = "item";
  for (const segment of path) {
    holder = own(holder, key);
    key = segment;
    if (typeof holder !== "object" || holder === null) throw new Error(`nothing at ${pathText(path)}`);
  }
  if (edit.op === "set") {
    holder[key] = edit.value;
    return root.item;
  }
  const target = own(holder, key);
  if (target === undefined) throw new Error(`nothing at ${pathText(path)}`);
  if (edit.op === "remove") Array.isArray(holder) ? holder.splice(Number(key), 1) : delete holder[key];
  else if (edit.op === "add") {
    if (typeof target !== "object" || Array.isArray(target)) throw new Error(`${pathText(path)} is not an object`);
    target[edit.key] = edit.value;
  } else {
    if (!Array.isArray(target)) throw new Error(`${pathText(path)} is not a list`);
    if (edit.op === "insert") target.splice(edit.index ?? target.length, 0, edit.value);
    else target.splice(edit.to, 0, ...target.splice(edit.from, 1));
  }
  return root.item;
};

/** The fields of `after` that `before` does not say already; one that is gone is emptied. */
const changedFields = (before: Listed, after: Listed): Listed => {
  const fields: Listed = {};
  for (const [name, value] of Object.entries(after))
    if (JSON.stringify(value) !== JSON.stringify(before[name])) fields[name] = value;
  for (const name of Object.keys(before)) if (!(name in after)) fields[name] = Array.isArray(before[name]) ? [] : "";
  return fields;
};

/** What `edit` comes to on a board whose items are `items`. Throws, saying why, when it comes to nothing. */
export const planEdit = (edit: DocEdit, items: readonly Listed[]): BoardChange => {
  const [list, id, ...path] = parsePath(edit.path ?? []);
  if (list !== "items") throw new Error("only a board's items can change: items[<id>]");
  if (id === undefined) {
    if (edit.op !== "insert" && edit.op !== "add") throw new Error("name the item by its id: items[<id>]");
    if (!isObject(edit.value) || !(String(edit.value.type) in FIELDS))
      throw new Error(`a new item needs a type: ${Object.keys(FIELDS).join(", ")}`);
    return { op: "add", item: wellFormed(edit.value) as Item };
  }
  if (typeof id === "number") throw new Error(`name the item by its id, not its number: items[${items[id]?.id ?? "<id>"}]`);
  const item = items.find((one) => one.id === id);
  if (!item) throw new Error("no such item on the board");
  if (path.length > 0) return { op: "change", id, fields: changeable(item.type, changedFields(item, editCopy(item, path, edit))) };
  if (edit.op === "remove") return { op: "remove", id };
  if (edit.op === "add") return { op: "change", id, fields: changeable(item.type, { [edit.key]: edit.value }) };
  if (edit.op !== "set" || !isObject(edit.value)) throw new Error("an item is set to an object of its fields");
  // An item set to some of its fields keeps the rest.
  return { op: "change", id, fields: changeable(item.type, changedFields(item, { ...item, ...edit.value })) };
};

/**
 * What `edits` would write over, as `items` say it: each field they change,
 * by its item (`shape:a1.steps`), and all a removed item says. Where an item
 * is does not count, so moving it is not a change to what it says.
 */
export const writtenOver = (edits: readonly DocEdit[], items: readonly Listed[]): Listed => {
  const over: Listed = {};
  for (const edit of edits) {
    const [list, id, field] = parsePath(edit.path ?? []);
    const item = list === "items" ? items.find((one) => one.id === id) : undefined;
    if (!item) continue;
    const set = edit.op === "add" ? [edit.key] : edit.op === "set" && isObject(edit.value) ? Object.keys(edit.value) : Object.keys(item);
    for (const name of field === undefined ? set : [String(field)]) if (!PLACE.includes(name)) over[`${id}.${name}`] = item[name] ?? null;
  }
  return over;
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { plan, planTouchesEveryObject, writesOver } from "./board-edits.harness";

declare namespace planEdit {
  /** each operation, on a board holding a note (n), worked steps (w) and a graph (g) */
  export type Plans = Table<
    typeof plan,
    [
      [
        args: [{ op: "insert"; path: "items"; value: { type: "note"; text: "check this"; near: "shape:w" } }],
        expected: { op: "add"; item: { type: "note"; text: "check this"; near: "shape:w" } },
      ],
      [args: [{ op: "remove"; path: "items[shape:n]" }], expected: { op: "remove"; id: "shape:n" }],
      [args: [{ op: "set"; path: "items[shape:n].text"; value: "bye" }], expected: { op: "change"; id: "shape:n"; fields: { text: "bye" } }],
      /** a path given as a list says the same */
      [args: [{ op: "set"; path: ["items", "shape:n", "text"]; value: "bye" }], expected: { op: "change"; id: "shape:n"; fields: { text: "bye" } }],
      /** a field it did not have yet */
      [args: [{ op: "set"; path: "items[shape:n].color"; value: "red" }], expected: { op: "change"; id: "shape:n"; fields: { color: "red" } }],
      /** set to some of its fields, an item keeps the rest */
      [args: [{ op: "set"; path: "items[shape:n]"; value: { text: "hi"; x: 40 } }], expected: { op: "change"; id: "shape:n"; fields: { x: 40 } }],
      /** inside a list, the whole list goes, each line with its id */
      [
        args: [{ op: "set"; path: "items[shape:w].steps[1].latex"; value: "2x = 4" }],
        expected: { op: "change"; id: "shape:w"; fields: { steps: [{ id: "s1"; latex: "2x + 3 = 7" }, { id: "s2"; latex: "2x = 4" }] } },
      ],
      [
        args: [{ op: "insert"; path: "items[shape:w].steps"; value: { latex: "x = 2" } }],
        expected: { op: "change"; id: "shape:w"; fields: { steps: [{ id: "s1"; latex: "2x + 3 = 7" }, { id: "s2"; latex: "2x = 10" }, { latex: "x = 2" }] } },
      ],
      [args: [{ op: "remove"; path: "items[shape:w].steps[0]" }], expected: { op: "change"; id: "shape:w"; fields: { steps: [{ id: "s2"; latex: "2x = 10" }] } }],
      [
        args: [{ op: "move"; path: "items[shape:w].steps"; from: 0; to: 1 }],
        expected: { op: "change"; id: "shape:w"; fields: { steps: [{ id: "s2"; latex: "2x = 10" }, { id: "s1"; latex: "2x + 3 = 7" }] } },
      ],
      [
        args: [{ op: "add"; path: "items[shape:w].steps[0]"; key: "why"; value: "given" }],
        expected: { op: "change"; id: "shape:w"; fields: { steps: [{ id: "s1"; latex: "2x + 3 = 7"; why: "given" }, { id: "s2"; latex: "2x = 10" }] } },
      ],
      [
        args: [{ op: "set"; path: "items[shape:g].expressions[0].latex"; value: "y=x^3" }],
        expected: { op: "change"; id: "shape:g"; fields: { expressions: [{ id: "e1"; latex: "y=x^3" }] } },
      ],
    ]
  >;

  /** what cannot be done is refused, saying why */
  export type Refusals = Table<
    typeof plan,
    [
      [args: [{ op: "set"; path: "items[1].text"; value: "bye" }], expected: "name the item by its id, not its number: items[shape:w]"],
      [args: [{ op: "remove"; path: "items[shape:gone]" }], expected: "no such item on the board"],
      [args: [{ op: "remove"; path: "items" }], expected: "name the item by its id: items[<id>]"],
      [args: [{ op: "insert"; path: "items"; value: { text: "hi" } }], expected: "a new item needs a type: math, note, text, rect, ellipse, arrow, steps, numberline, desmos, image"],
      [args: [{ op: "set"; path: "items[shape:n].latex"; value: "x" }], expected: "the latex of a note item cannot be changed"],
      [args: [{ op: "set"; path: "items[shape:n]"; value: { type: "math"; latex: "x" } }], expected: "the type and latex of a note item cannot be changed"],
      [args: [{ op: "set"; path: "viewport.x"; value: 0 }], expected: "only a board's items can change: items[<id>]"],
      [args: [{ op: "remove"; path: "items[shape:n].points[0]" }], expected: "nothing at points[0]"],
      [args: [{ op: "insert"; path: "items[shape:n].text"; value: "x" }], expected: "text is not a list"],
      /** a value of the wrong kind, which would be stored and show as nothing */
      [args: [{ op: "set"; path: "items[shape:w].steps[1].latex"; value: 4 }], expected: "steps must be a list of lines, each with its latex"],
      [args: [{ op: "set"; path: "items[shape:n].x"; value: "300" }], expected: "x must be a number"],
      [args: [{ op: "insert"; path: "items"; value: { type: "rect"; x: "300"; y: 0 } }], expected: "x must be a number"],
      [
        args: [{ op: "insert"; path: "items"; value: { type: "numberline"; points: [{ x: "4" }] } }],
        expected: "points must be a list of points, each with x, a number",
      ],
      /** what every object has is not the item's */
      [args: [{ op: "add"; path: "items[shape:n].__proto__"; key: "x"; value: 1 }], expected: "nothing at __proto__"],
      [args: [{ op: "set"; path: "items[shape:n].__proto__.x"; value: 1 }], expected: "nothing at __proto__.x"],
    ]
  >;

  /** and no edit changes what every object on the page has */
  export type LeavesEveryObjectAlone = Expect<Invoke<typeof planTouchesEveryObject, []>, "=", false>;
}

declare namespace writtenOver {
  /** the fields an edit changes, as they are; nothing for a new item, or for where one is */
  export type Fields = Table<
    typeof writesOver,
    [
      [args: [{ op: "set"; path: "items[shape:n].text"; value: "bye" }], expected: { "shape:n.text": "hi" }],
      [args: [{ op: "set"; path: "items[shape:n]"; value: { text: "bye"; x: 40 } }], expected: { "shape:n.text": "hi" }],
      /** inside a list, the whole list: that is what is written */
      [
        args: [{ op: "remove"; path: "items[shape:w].steps[0]" }],
        expected: { "shape:w.steps": [{ id: "s1"; latex: "2x + 3 = 7" }, { id: "s2"; latex: "2x = 10" }] },
      ],
      [args: [{ op: "remove"; path: "items[shape:n]" }], expected: { "shape:n.id": "shape:n"; "shape:n.type": "note"; "shape:n.text": "hi" }],
      [args: [{ op: "add"; path: "items[shape:n]"; key: "color"; value: "red" }], expected: { "shape:n.color": null }],
      [args: [{ op: "set"; path: "items[shape:n].x"; value: 40 }], expected: {}],
      [args: [{ op: "insert"; path: "items"; value: { type: "note"; text: "new" } }], expected: {}],
    ]
  >;
}
