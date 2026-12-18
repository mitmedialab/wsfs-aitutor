/**
 * How the file tree spells paths, and which names it may not change.
 *
 * The workspace writes a folder's path without a trailing separator and the
 * tree with one, so both spellings name the same row; a name already taken
 * is numbered the way the tree numbers a draft; and a starter file with
 * text above it, held by its path (`headers.ts`), keeps that path. Shared by
 * the tree's model (`tree-model.ts`), its bridge to the workspace
 * (`tree-sync.svelte.ts`) and its menu (`tree-menu.svelte.ts`).
 */
import type { Workspace } from "../wsfs";
import { headerFor, headerIn } from "./headers";

/** A workspace entry's id. */
export type Id = string;

/** A path as the tree spells it: a folder's ends in `/`. */
export type Path = string;

/** A folder's path carries a trailing separator; the workspace's does not. */
export const sanitizeForTree = (path: string, folder: boolean) =>
  folder ? `${path}/` : path;

/** Either spelling of a path names the same row, so both are asked about. */
export const bothSpellings = (path: string) => [
  path,
  path.endsWith("/") ? path.slice(0, -1) : `${path}/`,
];

/**
 * The same numbering the tree gives a draft whose name is taken, so an
 * upload that lands beside an entry of the same name reads like every other
 * duplicate here rather than like a second convention.
 */
export const numberPath = (path: string, suffix: number) => {
  if (path.endsWith("/")) return `${path.slice(0, -1)}-${suffix}/`;
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/")
    ? `${path.slice(0, dot)}-${suffix}${path.slice(dot)}`
    : `${path}-${suffix}`;
};

/**
 * Where the paths of one upload land inside `into` (`""` is the root, a
 * folder ends in `/`), given which paths are `isTaken` already.
 *
 * Only a path's FIRST segment can collide with anything already there --
 * what is below that is inside something this upload is bringing with it --
 * so that is the only segment renamed, numbered as above, and every file
 * under a folder renamed this way follows it. Merging into an existing
 * folder of the same name would be the other answer, and it is the one that
 * can overwrite somebody's work.
 *
 * Call it once per upload and ask it about each path: nothing is in the tree
 * yet, because nothing has been added yet, so the names this upload has
 * already spoken for are only written down here.
 */
export const createPlacer = (isTaken: (path: Path) => boolean, into: Path = "") => {
  const placements = new Map<Path, Path>();
  const reservations = new Set<Path>();
  const vacant = (path: Path): Path => {
    const isUsed = (candidate: Path) =>
      bothSpellings(candidate).some(
        (spelling) => isTaken(spelling) || reservations.has(spelling),
      );
    let suffix = 0;
    let candidate = path;
    while (isUsed(candidate)) candidate = numberPath(path, ++suffix);
    return candidate;
  };
  return (path: Path): Path => {
    const [head = "", ...rest] = path.split("/");
    const inFolder = rest.length > 0;
    const key = `${into}${head}${inFolder ? "/" : ""}`;
    let free = placements.get(key);
    if (free === undefined) {
      free = vacant(key);
      placements.set(key, free);
      for (const spelling of bothSpellings(free)) reservations.add(spelling);
    }
    return inFolder ? `${free}${rest.join("/")}` : free;
  };
};

/** How many segments deep a path is: a folder sorts before what lives in it. */
export const depth = (path: string) => path.split("/").length;

/** The last segment, whichever kind of path it is. */
export const nameIn = (path: string) =>
  path.replace(/\/+$/, "").split("/").pop() ?? "";

/** Where the workspace says an entry belongs, spelled the tree's way. */
export const pathInWorkspace = (
  workspace: Pick<Workspace, "index" | "entries">,
  entry: Id,
): string | undefined => {
  const path = workspace.index().of(entry);
  if (path === undefined) return undefined;
  const isFolder = workspace.entries().get(entry)?.type === "folder";
  return sanitizeForTree(path, isFolder);
};

/**
 * WHETHER SOMETHING IS WRITTEN DOWN ABOUT THIS FILE, or about a file in this
 * folder.
 *
 * What is shown above a starter file is held BY PATH -- see `headers.ts` --
 * so renaming or moving the file, or a folder it is in, is how a student
 * loses what they were asked, silently and with no way back from inside the
 * panel. The path is load bearing, so it is not theirs to change.
 */
export const isSpokenFor = (path: Path) =>
  path.endsWith("/") ? headerIn(path) : headerFor(path) !== undefined;

/**
 * Whether a change would take a spoken-for file's PATH away from it.
 *
 * Asked of the paths rather than of which event carried them, because the
 * tree has two that can arrive here and both change a path: its `rename`
 * is the rename input, its `move` is a drag. Either takes the file, or the
 * folder holding it, somewhere its text is not.
 */
export const renames = (from: Path, to: Path) => isSpokenFor(from) && from !== to;

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `tree-paths.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { checkGuard, placeAmong } from "./tree-paths.harness";

declare namespace createPlacer {
  /** At the root, as the Upload button has always placed what it is given. */
  export type AtTheRoot = Table<
    typeof placeAmong,
    [
      [args: [paths: ["lib/"], into: "", uploads: ["main.py"]], expected: ["main.py"]],
      [args: [paths: ["main.py"], into: "", uploads: ["main.py"]], expected: ["main-1.py"]],
      [args: [paths: ["proj/"], into: "", uploads: ["proj/a.py", "proj/sub/b.py"]], expected: ["proj-1/a.py", "proj-1/sub/b.py"]],
    ]
  >;

  /**
   * Inside the folder it was dropped on, numbered by what is in THAT folder:
   * a name the root uses is free one level down.
   */
  export type IntoAFolder = Table<
    typeof placeAmong,
    [
      [args: [paths: ["main.py", "lib/"], into: "lib/", uploads: ["main.py"]], expected: ["lib/main.py"]],
      [args: [paths: ["lib/", "lib/util.py"], into: "lib/", uploads: ["util.py"]], expected: ["lib/util-1.py"]],
      [args: [paths: ["lib/", "lib/proj/"], into: "lib/", uploads: ["proj/", "proj/a.py"]], expected: ["lib/proj-1/", "lib/proj-1/a.py"]],
    ]
  >;

  /**
   * A file and a folder of one name collide whichever is arriving, and so do
   * two parts of the same upload.
   */
  export type EitherKind = Table<
    typeof placeAmong,
    [
      [args: [paths: ["notes"], into: "", uploads: ["notes/a.md"]], expected: ["notes-1/a.md"]],
      [args: [paths: [], into: "", uploads: ["notes", "notes/a.md"]], expected: ["notes", "notes-1/a.md"]],
    ]
  >;
}

declare namespace renames {
  /**
   * A starter file with text above it (`main.py`, `week1/hello.py`) keeps
   * its path: not renamed, not moved, and its folder neither. Anything else
   * goes where it is put.
   */
  export type ByPath = Table<
    typeof checkGuard,
    [
      [args: [from: "main.py", to: "answer.py"], expected: true],
      [args: [from: "main.py", to: "done/main.py"], expected: true],
      [args: [from: "week1/", to: "week2/"], expected: true],
      [args: [from: "week1/hello.py", to: "hello.py"], expected: true],
      [args: [from: "notes.md", to: "old/notes.md"], expected: false],
      [args: [from: "lib/", to: "src/"], expected: false],
      [args: [from: "week1", to: "week2"], expected: false],
    ]
  >;
}
