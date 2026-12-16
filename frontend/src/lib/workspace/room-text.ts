/**
 * A room's shared text made to say something: changing as little as
 * possible (`become`), two people's changes to one text merged as Yjs merges
 * them (`merged`), and what a person typed before their editor was bound
 * carried into the room (`carryIn`, which `open-file.svelte.ts` calls).
 */
import * as Y from "yjs";

import { deltaBetween, editsFor } from "../wsfs";

/** The name a room's text has in its document. */
export const CONTENT = "content";

/**
 * Make a shared text say `next`, changing as little as possible.
 *
 * Never a replacement. The positions a CRDT hands out are what let two people
 * type in one paragraph at once, and clearing the text throws every one of
 * them away -- so a "replace" between two clients is how one of them silently
 * undoes the other.
 */
export const become = (text: Y.Text, next: string) => {
  const edits = editsFor(deltaBetween(text.toString(), next));
  if (edits.length === 0) return;
  (text.doc as Y.Doc).transact(() => {
    for (const edit of edits) {
      if ("insert" in edit) text.insert(edit.at, edit.insert);
      else text.delete(edit.at, edit.remove);
    }
  });
};

/**
 * Two texts made from `opened` without either seeing the other, as one: each
 * change where it was made, as Yjs merges two people typing at once.
 *
 * Done in two scratch documents that both begin as `opened`, because the
 * changes are known only as texts: the difference from `opened` to each is
 * what each person did.
 */
export const merged = (opened: string, ours: string, theirs: string): string => {
  const base = new Y.Doc();
  base.getText(CONTENT).insert(0, opened);
  const start = Y.encodeStateAsUpdate(base);
  const made = (text: string) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, start);
    become(doc.getText(CONTENT), text);
    return doc;
  };
  const [mine, others] = [made(ours), made(theirs)];
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(others, Y.encodeStateVector(mine)));
  const out = mine.getText(CONTENT).toString();
  for (const doc of [base, mine, others]) doc.destroy();
  return out;
};

/**
 * Put what a person typed into an editor that opened on `opened`, before the
 * editor was bound to `text`, into `text`.
 *
 * NOTHING TYPED IS DROPPED. When the room still says `opened`, the person's
 * typing is the whole difference and goes in as it is. When the room has
 * moved on -- somebody typed while this editor was opening, or the room holds
 * work from a session that closed before a store landed -- both are kept,
 * merged as if the editor had been in the room all along. Making the room
 * say `typed` would delete the others' text; leaving it as it is drops the
 * person's, in front of them, the moment the binding makes the editor say
 * what the room does.
 *
 * NOTHING TYPED IS ADDED TWICE: a room that already says `typed` is left
 * alone.
 */
export const carryIn = (text: Y.Text, opened: string, typed: string) => {
  const holds = text.toString();
  if (typed === opened || holds === typed) return;
  become(text, holds === opened ? typed : merged(opened, typed, holds));
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `room-text.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { carriedIn } from "./room-text.harness";

declare namespace CarryingIn {
  /**
   * Typing done in an editor before it was bound to its room reaches the
   * room, whatever reached the room meanwhile, and only once.
   */
  export type Carried = Table<
    typeof carriedIn,
    [
      /** the room still says what the editor opened on: the typing goes in as it is */
      [args: [opened: "a = 1\n", typed: "a = 12\n", holds: "a = 1\n"], expected: "a = 12\n"],
      /** somebody added a line above while it opened: both are kept */
      [
        args: [opened: "a = 1\nb = 2\n", typed: "a = 1\nb = 2\nc = 3\n", holds: "# sums\na = 1\nb = 2\n"],
        expected: "# sums\na = 1\nb = 2\nc = 3\n",
      ],
      /** somebody took a line out while it opened, and the person changed another: both changes stand */
      [args: [opened: "a = 1\nb = 2\n", typed: "a = 1\nb = 20\n", holds: "b = 2\n"], expected: "b = 20\n"],
      /** the room already says what was typed: it is not added twice */
      [args: [opened: "a = 1\n", typed: "a = 12\n", holds: "a = 12\n"], expected: "a = 12\n"],
      /** nothing was typed: the room is left as it is */
      [args: [opened: "a = 1\n", typed: "a = 1\n", holds: "a = 1\nb = 2\n"], expected: "a = 1\nb = 2\n"],
    ]
  >;
}
