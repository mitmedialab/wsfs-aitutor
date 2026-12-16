/**
 * JSON written and described for people and models to read: `layout`, the
 * way a whole document is written out (a new file, a list a repair writes
 * back, a test's fixture); `PLAIN_FORMAT`, any JSON at all as a document;
 * and `describeJson`, a plain document's shape and problems in words, for
 * the tutor.
 *
 * `document.ts` is the document these describe; `list-repairs.ts` writes
 * with `layout` too.
 */
import type { Json } from "./parse";
import { PLAIN } from "./settle";
import type { Format, JsonDocument } from "./document";

/** A document's value as two spaces of JSON, arrays of plain values on one line -- the way people and models read a grid. */
export const layout = (value: Json, indent = ""): string => {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((one) => one === null || typeof one !== "object")) return `[${value.map((one) => JSON.stringify(one)).join(", ")}]`;
    const inner = `${indent}  `;
    return `[\n${value.map((one) => inner + layout(one, inner)).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    const inner = `${indent}  `;
    return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${layout(value[key], inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
};

/** Any JSON at all: every string is text. What a plain `.json` file is. */
export const PLAIN_FORMAT: Format<Json | undefined> = { policy: PLAIN, empty: () => ({}), read: (value) => value };

/** A plain JSON document in words: its shape at the top, and its problems. */
export const describeJson = (doc: JsonDocument<Json | undefined>) => {
  const value = doc.value;
  const shape =
    Array.isArray(value)
      ? `a list of ${value.length}`
      : value !== null && typeof value === "object"
        ? `an object with ${Object.keys(value).length} keys: ${Object.keys(value).slice(0, 40).join(", ")}`
        : value === undefined
          ? "nothing yet"
          : `a single ${typeof value}`;
  const problems = doc.problems;
  return [`JSON: ${shape}.`, ...(problems.length ? [`Problems in the text: ${problems.map((one) => `line ${one.line}: ${one.message}`).join("; ")}`] : [])].join("\n");
};
