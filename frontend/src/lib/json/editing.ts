/** What a row of the structured editor is handed by the tree that holds it. */
import type { Action } from "./compile";
import type { Json, Kind, Node } from "./parse";

/** The edit in progress, wherever its anchor has moved to by now. */
export type ActiveEdit = { offset: number; field: "value" | "key"; draft: string };

export type Control = {
  /** Do it, or say why not. True when it was done. */
  act: (action: Action) => boolean;
  /** Start editing a node's value or key as text, from `draft`: the row then shows {@link ActiveEdit}. */
  begin: (node: Node, field: "value" | "key", draft: string) => void;
  /** What the box being edited now holds. */
  draft: (draft: string) => void;
  /** Stop editing, without writing: writing is an `act`. */
  end: () => void;
  /** Show this offset in the file's text editor. */
  reveal: (offset: number) => void;
};

/** What a scalar typed into a box means, for the kind it is -- or undefined if it means nothing. */
export const parseDraft = (kind: Kind | "missing", draft: string): Json | undefined => {
  if (kind === "string") return draft;
  if (kind === "number") {
    const trimmedDraft = draft.trim();
    if (trimmedDraft === "") return undefined;
    const number = Number(trimmedDraft);
    return Number.isFinite(number) ? number : undefined;
  }
  return undefined;
};

/** The value a node becomes when its type is changed, keeping what it can. */
export const convert = (node: Node, kind: Kind): Json => {
  const value = node.value;
  switch (kind) {
    case "string":
      return value === undefined || value === null ? "" : String(value);
    case "number": {
      const number = Number(value);
      return typeof value !== "boolean" && Number.isFinite(number) ? number : 0;
    }
    case "boolean":
      return value === true || value === "true";
    case "null":
      return null;
    case "object":
      return {};
    case "array":
      return [];
  }
};

/** What a new item in a list starts as: like the last one, if there is one. */
export const freshFor = (list: Node): Json => {
  const last = list.children.at(-1);
  switch (last?.kind) {
    case "number":
      return 0;
    case "boolean":
      return false;
    case "object":
      return {};
    case "array":
      return [];
    case "null":
      return null;
    default:
      return "";
  }
};

/** The kinds a value can be changed to, in the order the type menu offers them. */
export const KINDS: Kind[] = ["string", "number", "boolean", "null", "object", "array"];

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { convertText, freshIn } from "./editing.harness";

declare namespace parseDraft {
  /** a string box means exactly what was typed; a number box a finite number or nothing; no other box is typed into */
  export type Meaning = Table<
    typeof parseDraft,
    [
      [args: [kind: "string", draft: " 4 "], expected: " 4 "],
      [args: [kind: "number", draft: " 4.5 "], expected: 4.5],
      [args: [kind: "number", draft: "-1e3"], expected: -1000],
      [args: [kind: "number", draft: "  "], expected: undefined],
      [args: [kind: "number", draft: "1e400"], expected: undefined],
      [args: [kind: "number", draft: "four"], expected: undefined],
      [args: [kind: "boolean", draft: "true"], expected: undefined],
    ]
  >;
}

declare namespace convert {
  /** a value changed to another type keeps what it can, and is otherwise that type's empty value */
  export type KeepsWhatItCan = Table<
    typeof convertText,
    [
      [args: [text: '"42"', kind: "number"], expected: 42],
      [args: [text: '"forty"', kind: "number"], expected: 0],
      /** a boolean is not a number, though `Number(true)` is 1 */
      [args: [text: "true", kind: "number"], expected: 0],
      [args: [text: '"true"', kind: "boolean"], expected: true],
      [args: [text: '"yes"', kind: "boolean"], expected: false],
      [args: [text: "7", kind: "string"], expected: "7"],
      [args: [text: "null", kind: "string"], expected: ""],
      [args: [text: '{"a": 1}', kind: "string"], expected: ""],
      [args: [text: "[1, 2]", kind: "object"], expected: {}],
      [args: [text: '"x"', kind: "array"], expected: []],
      [args: [text: '"x"', kind: "null"], expected: null],
    ]
  >;
}

declare namespace freshFor {
  /** a new item in a list is the empty value of the last item's type, or a string in an empty list */
  export type LikeTheLast = Table<
    typeof freshIn,
    [
      [args: [text: "[1, 2]"], expected: 0],
      [args: [text: "[true]"], expected: false],
      [args: [text: '[{"a": 1}]'], expected: {}],
      [args: [text: "[[1]]"], expected: []],
      [args: [text: "[null]"], expected: null],
      [args: [text: '["x"]'], expected: ""],
      [args: [text: "[]"], expected: ""],
    ]
  >;
}
