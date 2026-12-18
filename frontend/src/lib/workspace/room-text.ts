/**
 * A room's shared text made to say something: changing as little as
 * possible (`become`), two people's changes to one text merged as Yjs merges
 * them (`merge`), and what a person typed before their editor was bound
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
 * Two texts made from `base` without either seeing the other, as one: each
 * change where it was made, as Yjs merges two people typing at once.
 *
 * Done in two scratch documents that both begin as `base`, because the
 * changes are known only as texts: the difference from `base` to each is
 * what each person did.
 */
export const merge = (base: string, ours: string, theirs: string): string => {
  const baseDoc = new Y.Doc();
  baseDoc.getText(CONTENT).insert(0, base);
  const start = Y.encodeStateAsUpdate(baseDoc);
  const createDoc = (text: string) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, start);
    become(doc.getText(CONTENT), text);
    return doc;
  };
  const [mine, others] = [createDoc(ours), createDoc(theirs)];
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(others, Y.encodeStateVector(mine)));
  const out = mine.getText(CONTENT).toString();
  for (const doc of [baseDoc, mine, others]) doc.destroy();
  return out;
};

/**
 * Put what a person typed into an editor that opened on `base`, before the
 * editor was bound to `text`, into `text`.
 *
 * NOTHING TYPED IS DROPPED. When the room still says `base`, the person's
 * typing is the whole difference and goes in as it is. When the room has
 * moved on -- somebody typed while this editor was opening, or the room holds
 * work from a session that closed before a store landed -- both are kept,
 * merged as if the editor had been in the room all along. Making the room
 * say `ours` would delete the others' text; leaving it as it is drops the
 * person's, in front of them, the moment the binding makes the editor say
 * what the room does.
 *
 * NOTHING TYPED IS ADDED TWICE: a room that already says `ours` is left
 * alone.
 */
export const carryIn = (text: Y.Text, base: string, ours: string) => {
  const theirs = text.toString();
  if (ours === base || theirs === ours) return;
  become(text, theirs === base ? ours : merge(base, ours, theirs));
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `room-text.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { carryIntoRoom } from "./room-text.harness";

declare namespace CarryIn {
  /**
   * Typing done in an editor before it was bound to its room reaches the
   * room, whatever reached the room meanwhile, and only once.
   */
  export type CarriedTyping = Table<
    typeof carryIntoRoom,
    [
      /** the room still says what the editor opened on: the typing goes in as it is */
      [args: [base: "a = 1\n", ours: "a = 12\n", theirs: "a = 1\n"], expected: "a = 12\n"],
      /** somebody added a line above while it opened: both are kept */
      [
        args: [base: "a = 1\nb = 2\n", ours: "a = 1\nb = 2\nc = 3\n", theirs: "# sums\na = 1\nb = 2\n"],
        expected: "# sums\na = 1\nb = 2\nc = 3\n",
      ],
      /** somebody took a line out while it opened, and the person changed another: both changes stand */
      [args: [base: "a = 1\nb = 2\n", ours: "a = 1\nb = 20\n", theirs: "b = 2\n"], expected: "b = 20\n"],
      /** the room already says what was typed: it is not added twice */
      [args: [base: "a = 1\n", ours: "a = 12\n", theirs: "a = 12\n"], expected: "a = 12\n"],
      /** nothing was typed: the room is left as it is */
      [args: [base: "a = 1\n", ours: "a = 1\n", theirs: "a = 1\nb = 2\n"], expected: "a = 1\nb = 2\n"],
    ]
  >;
}
