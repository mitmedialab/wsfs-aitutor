/**
 * Which dialect of JSON a file is edited as, by its name alone. Its own
 * module, with no imports, so that the page can decide whether a file gets
 * the JSON tree without loading the JSON engine (`parse.ts` and the rest),
 * which comes only when such a file opens.
 */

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

