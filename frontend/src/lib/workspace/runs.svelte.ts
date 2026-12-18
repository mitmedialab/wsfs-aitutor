/**
 * How much of a file's run history goes on screen.
 *
 * A terminal that keeps every run is the right default for somebody working
 * through a program in steps -- the log reads as a record of what they tried.
 * It is the wrong one for somebody running the same file over and over to
 * chase one number, who then has to scroll past nine dead runs to read the
 * tenth. Neither is a mistake, so this is a setting rather than a decision.
 *
 * REMEMBERED, per browser. Whichever way somebody works, they work that way
 * for the whole sitting, and asking again on every reload -- or every file
 * they open -- is asking them to re-answer a question they have answered.
 *
 * NOT ONLY A VIEW. What the panel shows is also what a question to the tutor
 * carries: `tutor-question.ts` builds the runs it attaches through `selectShown`,
 * so a student who has hidden eight runs is not quietly sending them anyway.
 * The runs themselves are kept either way -- turning this back off brings the
 * history back, because nothing was thrown away to hide it.
 */

const KEY = "wsfs:runs:only-latest";

/**
 * Nothing at all when there is no storage to read, which is both a page being
 * rendered on a server and a browser that has been told to keep nothing.
 * Neither is a reason to fail to draw a terminal.
 */
const readStored = (): boolean | undefined => {
  try {
    const storedValue = globalThis.localStorage?.getItem(KEY);
    if (storedValue === null || storedValue === undefined) return undefined;
    return storedValue === "true";
  } catch {
    return undefined;
  }
};

const keep = (only: boolean) => {
  try {
    globalThis.localStorage?.setItem(KEY, String(only));
  } catch {
    /** A browser refusing to store this is not a reason to refuse to show it. */
  }
};

/**
 * Whether a terminal shows every run of a file or only the latest: one
 * reactive answer for the whole workspace, remembered in `localStorage`
 * unless `remember` is false.
 */
export class RunHistory {
  readonly #remember: boolean;
  #onlyLatest = $state(false);

  constructor({ remember = true }: { remember?: boolean } = {}) {
    this.#remember = remember;
    if (remember) this.#onlyLatest = readStored() ?? false;
  }

  /** Whether only the most recent run is shown. */
  get onlyLatest(): boolean {
    return this.#onlyLatest;
  }

  /** Remembered at once, unless this was made with `remember: false`. */
  set onlyLatest(to: boolean) {
    if (to === this.#onlyLatest) return;
    this.#onlyLatest = to;
    if (this.#remember) keep(to);
  }

  /**
   * The runs a panel shows, out of every run a file has.
   *
   * Generic because the two callers hold different things: the terminal has
   * runs paired with the number it draws beside each, and the question-asker
   * has the runs themselves. Both want the same slice of the same list, and
   * the rule for which slice lives here so they cannot drift apart.
   */
  selectShown<T>(runs: readonly T[]): T[] {
    return this.#onlyLatest ? runs.slice(-1) : [...runs];
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `runs.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { acrossAReload } from "./runs.harness";

declare namespace RunHistory {
  /**
   * Every run is shown until somebody asks for only the latest, and that
   * choice outlasts a reload -- but not into a history that does not
   * remember.
   */
  export type AcrossAReload = Expect<
    Invoke<typeof acrossAReload, []>,
    "=",
    {
      before: ["run 1", "run 2", "run 3"];
      after: ["run 3"];
      withoutMemory: ["run 1", "run 2", "run 3"];
    }
  >;
}
