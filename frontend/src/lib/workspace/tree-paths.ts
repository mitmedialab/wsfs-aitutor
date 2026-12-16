/**
 * How the file tree spells paths, and which names it may not change.
 *
 * The workspace writes a folder's path without a trailing separator and the
 * tree with one, so both spellings name the same row; a name already taken
 * is numbered the way the tree numbers a draft; and a file whose problem
 * statement is held by its name (`headers.ts`) keeps that name. Shared by
 * the tree's model (`tree-model.ts`), its bridge to the workspace
 * (`tree-sync.svelte.ts`) and its menu (`tree-menu.svelte.ts`).
 */
import type { Workspace } from "../wsfs";
import { headerFor } from "./headers";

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
export const numbered = (path: string, suffix: number) => {
  if (path.endsWith("/")) return `${path.slice(0, -1)}-${suffix}/`;
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/")
    ? `${path.slice(0, dot)}-${suffix}${path.slice(dot)}`
    : `${path}-${suffix}`;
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
 * WHETHER SOMETHING IS WRITTEN DOWN ABOUT THIS FILE.
 *
 * The problem a file is an answer to is held BY NAME -- see `headers.ts` --
 * so renaming the file is how a student loses the question they were asked,
 * silently and with no way back from inside the panel. The name is load
 * bearing, so it is not theirs to change.
 *
 * Only the name. Moving it into a folder is still allowed, because that
 * changes the path and not the name, and the table is keyed by the half
 * that did not move.
 */
export const spokenFor = (path: Path) => headerFor(path) !== undefined;

/**
 * Whether a change would take a spoken-for file's NAME away from it.
 *
 * Asked of the paths rather than of which event carried them, because the
 * tree has two that can arrive here and the distinction it draws is not the
 * one that matters: its `renamed` is the rename input, its `moved` is a
 * drag -- and a drag into a folder keeps the name, while a `move` that
 * changes the last segment is a rename whatever it was called on the way
 * in. The table is keyed by name, so the name is the only thing to guard.
 */
export const renames = (from: Path, to: Path) =>
  spokenFor(from) && nameIn(from) !== nameIn(to);
