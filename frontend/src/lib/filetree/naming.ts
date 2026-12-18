/**
 * Where a new entry goes, and what to call it before anyone has.
 *
 * A placeholder name is never what the user is left with -- a draft is opened
 * for renaming the moment it exists -- but the tree still needs a path to put
 * the row at, and that path has to be free.
 */
import type { Path } from "./model.svelte";

type Kind = "file" | "folder";

/** A trailing separator is how the tree says "folder"; nothing else does. */
export const placeholder = { file: "untitled", folder: "untitled/" } as const;

/** The folder `path` is in, with its trailing `/`; `""` at the root. */
export const parentOf = (path: Path): Path => {
  const withoutSlash = path.endsWith("/") ? path.slice(0, -1) : path;
  const lastSlash = withoutSlash.lastIndexOf("/");
  return lastSlash < 0 ? "" : withoutSlash.slice(0, lastSlash + 1);
};

/** Where a new entry lands: inside a directory, and beside a file. */
export const findTargetFolder = (item: { kind: "directory" | "file"; path: Path }): Path =>
  item.kind === "directory" ? item.path : parentOf(item.path);

/** Both spellings of a path collide, so a directory can never shadow a file. */
const isTaken = (has: (path: Path) => boolean, path: Path): boolean =>
  has(path) || has(path.endsWith("/") ? path.slice(0, -1) : `${path}/`);

const addNumber = (path: Path, suffix: number): Path => {
  if (path.endsWith("/")) return `${path.slice(0, -1)}-${suffix}/`;
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/")
    ? `${path.slice(0, dot)}-${suffix}${path.slice(dot)}`
    : `${path}-${suffix}`;
};

/**
 * `path`, or the first of `path-1`, `path-2`, … that is free. The number
 * goes before a file's extension and inside a folder's trailing `/`.
 */
export const vacant = (has: (path: Path) => boolean, path: Path): Path => {
  let suffix = 0;
  let candidate = path;
  while (isTaken(has, candidate)) candidate = addNumber(path, ++suffix);
  return candidate;
};

/** A free path for a new, not-yet-named `kind` inside `within`: `untitled`, `untitled-1`, … */
export const draftPath = (
  has: (path: Path) => boolean,
  within: Path,
  kind: Kind,
): Path => vacant(has, `${within}${placeholder[kind]}`);

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `naming.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { draftIn, vacantAmong } from "./naming.harness";

declare namespace draftPath {
  /**
   * The placeholder, or the first numbered one that is free. A folder and a
   * file of the same name collide whichever is being made, so a new folder
   * can never shadow a file and the other way round.
   */
  export type Cases = Table<
    typeof draftIn,
    [
      [args: [paths: [], within: "", kind: "file"], expected: "untitled"],
      [args: [paths: [], within: "src/", kind: "folder"], expected: "src/untitled/"],
      [args: [paths: ["untitled", "untitled-1"], within: "", kind: "file"], expected: "untitled-2"],
      [args: [paths: ["untitled/"], within: "", kind: "file"], expected: "untitled-1"],
      [args: [paths: ["untitled"], within: "", kind: "folder"], expected: "untitled-1/"],
    ]
  >;
}

declare namespace vacant {
  /**
   * The number goes before a file's extension -- but not before a dot in the
   * name of the folder it is in -- and inside a folder's trailing `/`.
   */
  export type NumberPlacement = Table<
    typeof vacantAmong,
    [
      [args: [paths: [], path: "main.py"], expected: "main.py"],
      [args: [paths: ["main.py"], path: "main.py"], expected: "main-1.py"],
      [args: [paths: ["v1.2/notes"], path: "v1.2/notes"], expected: "v1.2/notes-1"],
      [args: [paths: ["lib/"], path: "lib/"], expected: "lib-1/"],
    ]
  >;
}
