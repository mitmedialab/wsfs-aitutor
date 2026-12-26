/** A room's shared text, and how it is made to say something (`become`). */
import type * as Y from "yjs";

import { lineFeeds } from "../line-ends";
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
 *
 * With line feeds, whatever `next` has (`line-ends.ts`): one that says the same
 * with other line ends is no change. Answers whether there was one.
 */
export const become = (text: Y.Text, next: string): boolean => {
  const wanted = lineFeeds(next);
  const said = text.toString();
  if (said === wanted) return false;
  const edits = editsFor(deltaBetween(said, wanted));
  (text.doc as Y.Doc).transact(() => {
    for (const edit of edits)
      if ("insert" in edit) text.insert(edit.at, edit.insert);
      else text.delete(edit.at, edit.remove);
  });
  return true;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `room-text.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { makeItSay } from "./room-text.harness";

declare namespace become {
  /**
   * What a program writes goes into a room with line feeds, and changes only
   * what differs. The same text with other line ends is no change at all.
   */
  export type LineEnds = Table<
    typeof makeItSay,
    [
      [args: [before: "x,y\n1,2\n", next: "x,y\r\n1,2\r\n3,4\r\n"], expected: { isChanged: true; says: "x,y\n1,2\n3,4\n"; put: "3,4\n"; took: 0 }],
      [args: [before: "x,y\n1,2\n", next: "x,y\r\n1,2\r\n"], expected: { isChanged: false; says: "x,y\n1,2\n"; put: ""; took: 0 }],
    ]
  >;
}
