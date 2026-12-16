/**
 * What the tutor is told to keep in mind for a whole conversation: the
 * activity's description, or nothing when the activity has none.
 *
 * The server takes `null` for "nothing" and refuses an empty string, so an
 * activity nobody described would otherwise have every question refused.
 *
 * Its own module so it can be tested: `conversation.svelte.ts` reaches the
 * Python kernel through `tools.ts`, and the test runner cannot load that.
 */
export const standing = (description: string): string | null =>
  description === "" ? null : description;

import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace standing {
  /** A description goes to the tutor as it is. */
  export type Described = Expect<
    Invoke<typeof standing, ["Answer in one sentence."]>,
    "=",
    "Answer in one sentence."
  >;
  /** No description sends no instructions, not an empty string. */
  export type Undescribed = Expect<Invoke<typeof standing, [""]>, "=", null>;
}
