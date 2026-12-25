/**
 * A caret or a selection as places in a shared text: positions that move with
 * the characters they are by, whoever types around them.
 *
 * WHICH CHARACTER matters when somebody else types exactly where a caret is.
 * A Yjs position is by the character on its right unless told otherwise, and
 * y-monaco does not say otherwise. So two people typing at the end of one
 * file carried each other's caret along, a key at a time, and "total = 1"
 * beside "count = 2" was written "tcootuanlt  ==  12": nothing lost, and
 * both lines ruined. And a selection's end moved past whatever somebody
 * typed there, so typing over the selection deleted their words with it.
 *
 * Here a caret stays by the character on its LEFT, the one this person has
 * just typed, and a selection holds what was selected and nothing typed at
 * its edges.
 */
import * as Y from "yjs";

export type Places = { start: Y.RelativePosition; end: Y.RelativePosition };

/** By the character after an offset, or by the one before it. */
const AFTER = 0;
const BEFORE = -1;

/** The places of a selection from one offset to another, or of a caret when they are the same. */
export const placesOf = (text: Y.Text, from: number, to: number): Places => ({
  start: Y.createRelativePositionFromTypeIndex(text, from, from === to ? BEFORE : AFTER),
  end: Y.createRelativePositionFromTypeIndex(text, to, BEFORE),
});

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { afterTheyType, typeInTurn } from "./places.harness";

declare namespace placesOf {
  /**
   * Two people typing at one place, a letter each in turn: both words come
   * out whole, at the end of the text, in the middle of it and in an empty one.
   */
  export type SameSpot = Table<
    typeof typeInTurn,
    [
      [args: ["start ", 6], expected: "start twoone"],
      [args: ["[]", 1], expected: "[twoone]"],
      [args: ["", 0], expected: "twoone"],
    ]
  >;

  /** A selection, in brackets, once somebody typed "X" at an offset of "a word here", where 2 to 6 is selected. */
  export type Selection = Table<
    typeof afterTheyType,
    [
      [args: [2], expected: "a X[word] here"],
      [args: [4], expected: "a [woXrd] here"],
      [args: [6], expected: "a [word]X here"],
      [args: [0], expected: "Xa [word] here"],
    ]
  >;

  /** What was selected, replaced by somebody else: a caret is left, beside what they wrote. */
  export type Replaced = Expect<Invoke<typeof afterTheyType, [2, 4]>, "=", "a []X here">;
}
