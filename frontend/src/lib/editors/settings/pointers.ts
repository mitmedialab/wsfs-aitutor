/**
 * Three ways of saying where something is in a settings file, and the way
 * between them:
 *
 *   - a JSON POINTER (`/tutor/mode`, `/tags/0`, "" for the whole file): how
 *     the server says where a problem is (`backend/wsfs/watch.py`);
 *   - a form PATH (`tutor.mode`, `tags.0`, "" for the whole form): how
 *     suede.schemer names a field, and finds its element (`model.element`);
 *   - SEGMENTS (`["tutor", "mode"]`, `["tags", 0]`): how the JSON engine
 *     addresses a value in the file's text (`lib/json`), where a step into a
 *     list is a number.
 *
 * A key with a `.` in it can't be said as a form path; such a field is not
 * found on the form, and its problem is shown at the top instead.
 */
import type { Segment } from "../../json/parse";

/** A pointer's steps, unescaped (`~1` is `/`, `~0` is `~`). "" has none. */
const stepsOf = (pointer: string): string[] =>
  pointer === ""
    ? []
    : pointer
        .replace(/^\//, "")
        .split("/")
        .map((step) => step.replaceAll("~1", "/").replaceAll("~0", "~"));

/** A JSON pointer as the form names the field: `/tutor/mode` is `tutor.mode`. */
export const pathOf = (pointer: string): string => stepsOf(pointer).join(".");

/** A form path as a JSON pointer: `tutor.mode` is `/tutor/mode`. */
export const pointerOf = (path: string): string =>
  path === "" ? "" : `/${path.split(".").map((step) => step.replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;

/**
 * A form path as segments of the file, read against what the file holds
 * (`kindAt`: the kind of the value at some segments, or undefined where
 * there is none): a step into a list is a number. Where nothing is there
 * yet, a step of digits is taken to be into a list, as the form makes one.
 */
export const segmentsOf = (path: string, kindAt: (at: readonly Segment[]) => string | undefined): Segment[] => {
  if (path === "") return [];
  const segments: Segment[] = [];
  for (const step of path.split(".")) {
    const holder = kindAt(segments);
    const index = /^\d+$/.test(step) ? Number(step) : undefined;
    segments.push(index !== undefined && (holder === "array" || holder === undefined) ? index : step);
  }
  return segments;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { segmentsIn } from "./pointers.harness";

declare namespace pathOf {
  export type Cases = Table<
    typeof pathOf,
    [
      [args: [pointer: ""], expected: ""],
      [args: [pointer: "/slug"], expected: "slug"],
      [args: [pointer: "/tutor/mode"], expected: "tutor.mode"],
      [args: [pointer: "/tags/0"], expected: "tags.0"],
      /** escaped steps come back as they were written */
      [args: [pointer: "/a~1b/c~0d"], expected: "a/b.c~d"],
    ]
  >;
}

declare namespace pointerOf {
  export type Cases = Table<
    typeof pointerOf,
    [
      [args: [path: ""], expected: ""],
      [args: [path: "slug"], expected: "/slug"],
      [args: [path: "tutor.mode"], expected: "/tutor/mode"],
      [args: [path: "tags.0"], expected: "/tags/0"],
      [args: [path: "a/b.c~d"], expected: "/a~1b/c~0d"],
    ]
  >;
}

declare namespace segmentsOf {
  /** read against `{"tags": ["a"], "codes": {"7": true}}` */
  export type Cases = Table<
    typeof segmentsIn,
    [
      [args: [path: ""], expected: []],
      [args: [path: "tags"], expected: ["tags"]],
      /** into a list: a number */
      [args: [path: "tags.0"], expected: ["tags", 0]],
      /** a key of digits in an object stays a key */
      [args: [path: "codes.7"], expected: ["codes", "7"]],
      /** nothing there yet: digits are taken as a place in a new list */
      [args: [path: "steps.2.name"], expected: ["steps", 2, "name"]],
    ]
  >;
}
