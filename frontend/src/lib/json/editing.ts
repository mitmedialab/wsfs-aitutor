/** What a row of the structured editor is handed by the tree that holds it. */
import type { Action } from "./compile";
import type { Json, Kind, Node } from "./parse";

/** The edit in progress, wherever its anchor has moved to by now. */
export type Editing = { offset: number; field: "value" | "key"; draft: string };

export type Control = {
  /** Do it, or say why not. True when it was done. */
  act: (action: Action) => boolean;
  begin: (node: Node, field: "value" | "key", draft: string) => void;
  draft: (draft: string) => void;
  end: () => void;
  reveal: (offset: number) => void;
};

/** What a scalar typed into a box means, for the kind it is -- or undefined if it means nothing. */
export const typed = (kind: Kind | "missing", draft: string): Json | undefined => {
  if (kind === "string") return draft;
  if (kind === "number") {
    const trimmed = draft.trim();
    if (trimmed === "") return undefined;
    const number = Number(trimmed);
    return Number.isFinite(number) ? number : undefined;
  }
  return undefined;
};

/** The value a node becomes when its type is changed, keeping what it can. */
export const converted = (node: Node, kind: Kind): Json => {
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

export const KINDS: Kind[] = ["string", "number", "boolean", "null", "object", "array"];
