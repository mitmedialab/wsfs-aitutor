/**
 * What two texts have in common at either end, so that a change is written as
 * the characters that differ and nothing around them: for what is saved
 * (`wsfs/delta.ts`), and for what is typed in an editor over a JSON file
 * (`json/compile.ts`, `json/rebase.ts`).
 *
 * NEVER HALF A CHARACTER. An emoji takes two UTF-16 units, and most share
 * their first with each other. Compared unit by unit, 😀 made 😁 is only its
 * second unit replaced, and a `Y.Text` asked to do that stores U+FFFD in place
 * of both halves: the person sees `�` where they put an emoji.
 */

/** Whether `at` falls between the two units of one character of `text`. */
const isInsideCharacter = (text: string, at: number) => at > 0 && (text.codePointAt(at - 1) ?? 0) > 0xffff;

/** How many UTF-16 units `before` and `after` share at their start, and, past those, at their end: whole characters only. */
export const commonEnds = (before: string, after: string): { start: number; end: number } => {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && before[start] === after[start]) start += 1;
  if (isInsideCharacter(before, start) || isInsideCharacter(after, start)) start -= 1;
  let end = 0;
  while (end < most - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  if (isInsideCharacter(before, before.length - end) || isInsideCharacter(after, after.length - end)) end -= 1;
  return { start, end };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { typeEmoji } from "./common-ends.harness";

declare namespace commonEnds {
  export type Ends = Table<
    typeof commonEnds,
    [
      [args: [before: "abc", after: "abc"], expected: { start: 3; end: 0 }],
      [args: [before: "a cat", after: "a hat"], expected: { start: 2; end: 2 }],
      /** the shared character is counted once */
      [args: [before: "aa", after: "aaa"], expected: { start: 2; end: 0 }],
      /** these two share their first unit, and the next two their last */
      [args: [before: "x 😀.", after: "x 😁."], expected: { start: 2; end: 1 }],
      [args: [before: "x 😀.", after: "x 🨀."], expected: { start: 2; end: 1 }],
      /** one put before another, or taken out from before it */
      [args: [before: "😀", after: "😁😀"], expected: { start: 0; end: 2 }],
      [args: [before: "😁😀", after: "😀"], expected: { start: 0; end: 2 }],
    ]
  >;

  /** each way a change is written into a shared text leaves the emoji that was typed */
  export type InASharedText = Expect<
    Invoke<typeof typeEmoji, []>,
    "=",
    { saved: "x 😁"; inACard: "x 😁"; inAField: "x 😁" }
  >;
}
