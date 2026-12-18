/**
 * What is shown above a starter file: the text of the markdown file its
 * activity's settings name for it (`metadata` in `/activity/settings.json`),
 * as the server read it when the workspace opened (`metadata_text` in
 * `/workspace/default`'s answer). See `backend/routes/workspace/starter_files.py`.
 *
 * Keyed by the starter file's PATH in the person's work, exactly as the
 * workspace spells it (`main.py`, `week1/hello.py`): a file of the same name
 * in another folder has nothing above it, and a starter file moved or
 * renamed leaves its text behind -- which is why the tree keeps such a file
 * where it is (`isSpokenFor` in `tree-paths.ts`).
 *
 * The text is markdown, rendered by the same renderer the tutor's answers
 * go through, so lists, emphasis and code blocks draw the way they do in the
 * assistant panel.
 */

let byPath = new Map<string, string>();

/** What the open said is shown above each starter file, in place of what any open before said. */
export const setHeaders = (
  starters: readonly { path: string; metadata_text?: string | null }[],
) => {
  byPath = new Map(
    starters.flatMap(({ path, metadata_text }) =>
      metadata_text ? [[path, metadata_text] as const] : [],
    ),
  );
};

/** The markdown shown above the file at this path, if any. */
export const headerFor = (path: string): string | undefined => byPath.get(path);

/** Whether any file with a header is in this folder (`week1/`), at any depth. */
export const headerIn = (folder: string) =>
  [...byPath.keys()].some((path) => path.startsWith(folder));

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `headers.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { headerAt } from "./headers.harness";

declare namespace headerFor {
  /**
   * Keyed by PATH: only the starter file at that path has the text above it,
   * not a file of the same name elsewhere, nor one spelled another way.
   */
  export type ByPath = Table<
    typeof headerAt,
    [
      [args: [headerPath: "main.py", requestPath: "main.py"], expected: "## Count to ten"],
      [args: [headerPath: "week1/hello.py", requestPath: "week1/hello.py"], expected: "## Count to ten"],
      [args: [headerPath: "week1/hello.py", requestPath: "hello.py"], expected: undefined],
      [args: [headerPath: "main.py", requestPath: "drafts/main.py"], expected: undefined],
      [args: [headerPath: "Main.py", requestPath: "main.py"], expected: undefined],
    ]
  >;

  /** A starter file with no text above it, or empty text, has no header. */
  export type OnlyWithText = Table<
    typeof headerWith,
    [
      [args: [text: null], expected: undefined],
      [args: [text: ""], expected: undefined],
      [args: [text: "# Read me"], expected: "# Read me"],
    ]
  >;

  /** Each open says them all: what an open before said is gone. */
  export type EachOpenAnew = Table<
    typeof headerAfterAnotherOpen,
    [[args: [path: "main.py"], expected: undefined], [args: [path: "notes.md"], expected: "# Notes"]]
  >;
}

import type { headerAfterAnotherOpen, headerWith } from "./headers.harness";
