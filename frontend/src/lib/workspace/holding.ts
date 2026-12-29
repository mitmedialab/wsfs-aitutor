/**
 * What a running program waits for: a change of its own that the server has yet to
 * answer, or a file that isn't here yet (`makeChange` and `readInTheEnd` in
 * `wsfs/adapters`). It waits for as long as the server
 * is busy or out of reach, so the terminal it runs in says what for, and Stop
 * gives up on it.
 *
 * By kernel and weakly held, for the reasons in `asking.ts`: a kernel is given its
 * file system once, and shown by a different terminal every time.
 * A kernel is made before anybody runs anything on it, and may be waiting for a file
 * by then.
 */
import type { Wait } from "../wsfs/adapters";

/** Told what the program waits for, and `undefined` when it goes on. */
export type Show = (wait: Pick<Wait, "doing" | "path"> | undefined) => void;

/** How long a program waits before anybody is told. A write is answered in a fraction of this. */
const SHOWN_AFTER_MS = 700;

const waits = new WeakMap<object, Set<Wait>>();
const shows = new WeakMap<object, Show>();

export const holding = {
  /** Tell `show` what this kernel's program waits for, or stop telling. Set for the length of a run. */
  by: (kernel: object, show: Show | undefined) => {
    if (show === undefined) return void shows.delete(kernel);
    shows.set(kernel, show);
    const [before] = waits.get(kernel) ?? [];
    if (before !== undefined) show(before);
  },

  /** This kernel's program waits. Returns what to call once it does no more. */
  begin: (kernel: object | undefined, wait: Wait): (() => void) => {
    if (kernel === undefined) return () => undefined;
    const held = waits.get(kernel) ?? new Set();
    waits.set(kernel, held.add(wait));
    const timer = setTimeout(() => shows.get(kernel)?.(wait), SHOWN_AFTER_MS);
    return () => {
      clearTimeout(timer);
      held.delete(wait);
      shows.get(kernel)?.(undefined);
    };
  },

  /** The program is being stopped: whatever it waits for is wanted by nobody. */
  withdraw: (kernel: object | undefined) => {
    if (kernel !== undefined) waits.get(kernel)?.forEach((wait) => wait.withdraw());
  },
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `holding.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { waitBeforeAnybodyLooks } from "./holding.harness";

declare namespace holding {
  /** A run given a kernel that waits already is told what for. It said "running…" for as long as that took. */
  export type AsItStarts = Expect<Invoke<typeof waitBeforeAnybodyLooks, []>, "=", ["read main.py", undefined]>;
}
