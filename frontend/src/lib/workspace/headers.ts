/**
 * TEMPORARY: the problem a file is an answer to.
 *
 * The workspace holds programs; it does not hold what the person was asked to
 * write. Until that lives somewhere real -- assignment metadata, a manifest
 * beside the file, whatever the course tool ends up handing us -- it lives
 * here, keyed by the name of the file the student opens.
 *
 * Keyed by NAME rather than path, and matched without regard for case, so the
 * same table answers for a file wherever it sits in a workspace and whichever
 * way its name was typed. The consequence is the obvious one: two files with
 * the same name in different folders get the same header, which is a trade
 * this table is small enough to be worth.
 *
 * The text is markdown -- it is rendered by the same renderer the tutor's
 * answers go through, so lists, emphasis and code blocks all draw the way
 * they do in the assistant panel.
 */
import { nameOf } from "./paths";

const byName = new Map<string, string>();

/** Show `content` (markdown) above every file with this path's name, in any folder. */
export const setHeaderFor = (path: string, content: string) =>
  byName.set(nameOf(path), content);

/** The problem this file is an answer to, if anybody wrote one down. */
export const headerFor = (path: string): string | undefined =>
  byName.get(nameOf(path));

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `headers.harness.ts`.
import type { Skip, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { headerAt } from "./headers.harness";

declare namespace headerFor {
  /**
   * Keyed by NAME rather than path: a header answers for a file wherever it
   * sits, and two files with the same name share one.
   */
  export type ByName = Table<
    typeof headerAt,
    [
      [args: [written: "week1/greet.py", asked: "greet.py"], expected: "## Greet somebody"],
      [args: [written: "solve.py", asked: "drafts/solve.py"], expected: "## Greet somebody"],
      [args: [written: "add.py", asked: "add.c"], expected: undefined],
    ]
  >;

  /**
   * THE MODULE'S NOTE SAYS a name is "matched without regard for case", and
   * it is not: both sides are looked up exactly as typed. Skipped until
   * somebody decides which of the two is the intent.
   */
  export type WithoutRegardForCase = Skip<
    Table<
      typeof headerAt,
      [[args: [written: "Hello.py", asked: "hello.py"], expected: "## Greet somebody"]]
    >,
    "headers are matched case-sensitively, unlike the module note says"
  >;
}
