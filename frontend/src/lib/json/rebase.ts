/**
 * A keystroke made on what a person SAW, done to the text as it is NOW
 * (`rebase`), over `splice`: the one stretch in which two strings differ.
 *
 * What a format's text field typed into does (`JsonDocument.type`, in
 * `document.ts`), and the typing a mover carries into where an item went;
 * what a notebook cell's source does (`notebook/model.ts`). A board merges
 * a label's text over the same `splice` (`whiteboard/edits.ts`).
 */

/** The one stretch `before` -> `after` changed: where, how much of `before` went, and what came in. */
export const splice = (before: string, after: string) => {
  const most = Math.min(before.length, after.length);
  let at = 0;
  while (at < most && before[at] === after[at]) at++;
  let end = 0;
  while (end < most - at && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { at, removedCount: before.length - at - end, insertedText: after.slice(at, after.length - end) };
};

/**
 * A keystroke made on what a person SAW, done to the text as it is NOW.
 *
 * A box shows the last good reading while the file is broken (somebody's
 * typing mid-merge), and the file's text can be ahead of it: others'
 * characters the box has not shown yet. Writing the box's new value as it
 * stands would diff those away -- deleting what the person never saw (the
 * loss soaks found exactly this). So the person's change is taken as a
 * splice of what they saw (`base` -> `mine`) and made on `now`: before or
 * after the others' change it moves with it; overlapping it, it deletes none
 * of theirs.
 */
export const rebase = (base: string, mine: string, now: string): string => {
  if (now === base) return mine;
  const ours = splice(base, mine);
  const theirs = splice(base, now);
  const placeOurs = (at: number, removedCount: number) => now.slice(0, at) + ours.insertedText + now.slice(at + removedCount);
  if (ours.at + ours.removedCount <= theirs.at) return placeOurs(ours.at, ours.removedCount);
  if (ours.at >= theirs.at + theirs.removedCount) return placeOurs(ours.at + theirs.insertedText.length - theirs.removedCount, ours.removedCount);
  // Overlapping: only what is before theirs is deleted; ours goes in beside theirs.
  return ours.at < theirs.at ? placeOurs(ours.at, Math.min(ours.removedCount, theirs.at - ours.at)) : placeOurs(theirs.at + theirs.insertedText.length, 0);
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace rebase {
  /** a keystroke on what was seen, made on what is there now: nothing unseen is deleted */
  export type Rebase = Table<
    typeof rebase,
    [
      /** nothing new: as typed */
      [args: ["cat", "cart", "cat"], expected: "cart"],
      /** theirs after: both */
      [args: ["cat", "Cat", "cats"], expected: "Cats"],
      /** theirs before: ours moves with it */
      [args: ["cat", "cats", "the cat"], expected: "the cats"],
      /** erasing on a stale box takes only what was erased */
      [args: ["cat", "ca", "black cat"], expected: "black ca"],
      /** the box was emptier than the file: typing adds, never removes */
      [args: ["", "x", "abc"], expected: "xabc"],
      /** overlapping: theirs stays */
      [args: ["abcd", "aXd", "abYcd"], expected: "aXYcd"],
    ]
  >;
}
