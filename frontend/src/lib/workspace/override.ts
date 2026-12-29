/**
 * Writes that reach a file somebody has open: what the editor's file
 * provider and the kernels' filesystem see in place of the workspace.
 *
 * A file open in a tab is the shared text in its room, not what the server
 * last stored. So a read answers from the room, a write goes into it (and is
 * stored from there). Anything not open falls through to the workspace, and so
 * do bytes: no text can take them, and the room hears of them as it does of
 * anybody's (`Room.hear`). So does a file that bytes were written over while it is
 * open: what its tab still shows is no longer the file. And so does one whose
 * document isn't here yet. Its tab shows the text from when it was opened, and the
 * file may have moved on.
 * `Workspace.svelte` hands the one it builds to the editor (`provider`) and
 * to both kernels (`kernels.ts`).
 */
import { lineFeeds } from "../line-ends";
import { mergeLines } from "../wsfs";
import type { FileOverride } from "../wsfs/adapters";
import { become } from "./room-text";
import type { Id, Model as FileTreeModel } from "./tree-model";
import type { OpenFile } from "./open-file.svelte";

/** The override for one workspace's open files, looked up by path through the tree's mapping. */
export const openFilesOverride = ({
  mapping,
  openFiles,
}: {
  mapping: Pick<FileTreeModel["mapping"], "of">;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
}): FileOverride => ({
  get: (path) => {
    const id = mapping.of(path);
    const sharedText = id ? openFiles.get(id)?.sharedText : undefined;
    if (sharedText?.room === undefined || sharedText.room.replacement !== undefined) return undefined;
    return { text: sharedText.source, version: sharedText.version };
  },
  put: (path, value, madeFrom) => {
    const id = mapping.of(path);
    if (!id) return false;
    const file = openFiles.get(id);
    const sharedText = file?.sharedText;
    if (sharedText?.room?.replacement !== undefined) return false;
    /**
     * The editor writing back what it is already showing.
     *
     * It does this as it opens a file, and storing it is never right. At
     * best it is a version identical to the one before it. At worst --
     * and this is the one that cost somebody a line -- a write of this
     * person's own is still in flight, so what the panel opened on is the
     * text from BEFORE it, and putting that back is that write undone by
     * the act of looking at the file.
     *
     * Taken and dropped rather than passed on, because there is nothing
     * in it: it is a copy of what this panel is holding. ONLY THE EDITOR'S. A
     * program says what it made its text from. The same with other line
     * ends is this too: a document has line feeds, whatever its file has.
     */
    if (madeFrom === undefined && sharedText !== undefined && lineFeeds(value) === lineFeeds(sharedText.source))
      return true;
    /**
     * With no document yet there is nothing to put it in. It is written the
     * ordinary way, and comes with the document. So is what a program of
     * somebody who may only read the file writes: the server refuses it, and
     * in the room it would look written to them.
     */
    const room = sharedText?.room;
    if (room === undefined || file?.readonly) return false;

    // What was typed since the program read the file is not its to take out.
    const next = madeFrom === undefined ? value : mergeLines(lineFeeds(madeFrom), lineFeeds(value), room.text.toString());
    // Only if it actually said something new: a version identical to the one before it is waste.
    if (become(room.text, next)) void sharedText?.store("write").catch(() => undefined);
    return true;
  },
});

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `override.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { writeBesideAClassmate, writeFromAProgram, writeFromAReadersProgram, writeOverAnOpenFileOfBytes } from "./override.harness";

type ChangedSince = "f was not saved: somebody else had changed it. What was written is in the file's History.";
type NotRead = "f was not saved: the program hasn't read what it says. What was written is in the file's History.";

declare namespace openFilesOverride {
  /**
   * Python's `csv` ends its rows with "\r\n". In a file somebody has open they
   * end with "\n", which is what the program reads back. Writing the same rows
   * again is no change, and stores no version.
   */
  export type RowsFromAProgram = Expect<
    Invoke<typeof writeFromAProgram, ["x,y\n", ["x,y\r\n1,2\r\n", "x,y\r\n1,2\r\n", "x,y\r\n1,2\r\n3,4\r\n"]]>,
    "=",
    { readBack: ["x,y\n1,2\n", "x,y\n1,2\n", "x,y\n1,2\n3,4\n"]; stores: 2 }
  >;

  /** Once bytes were written over a file, a program reads those and writes the file, though its tab still shows the text it had. */
  export type OverAnOpenFileOfBytes = Expect<
    Invoke<typeof writeOverAnOpenFileOfBytes, []>,
    "=",
    { read: undefined; isTaken: false; says: "x,y\n" }
  >;

  /** A program run by somebody who may only read the file changes nothing on screen: its write goes to the server, which refuses it. */
  export type FromAReader = Expect<
    Invoke<typeof writeFromAReadersProgram, ["x,y\n", "x,y\n1,2\n"]>,
    "=",
    { isTaken: false; says: "x,y\n"; stores: 0 }
  >;

  /**
   * A PROGRAM'S WRITE NEVER TAKES OUT WHAT A CLASSMATE TYPED SINCE IT READ THE FILE.
   * And it is told "done" only if what it wrote is in the file.
   */
  export type BesideAClassmate = Table<
    typeof writeBesideAClassmate,
    [
      /** in no tab: refused, and kept in the History */
      [args: ["closed", "adds a line"], expected: { read: "a\none\n"; told: [ChangedSince]; says: "a\none\nCLASSMATE\n"; inHistory: ["a\none\nrow\n"] }],
      [args: ["closed since", "adds a line"], expected: { read: "a\none\n"; told: [ChangedSince]; says: "a\none\nCLASSMATE\n"; inHistory: ["a\none\nrow\n"] }],
      [args: ["closed", "writes it back"], expected: { read: "a\none\n"; told: [ChangedSince]; says: "a\none\nCLASSMATE\n"; inHistory: ["a\none\n"] }],
      /** but not if the newer version says what it read, which its tab saved as it was closed */
      [args: ["typed in, and closed since", "adds a line"], expected: { read: "a\none\nown\n"; told: ["done"]; says: "a\none\nown\nrow\n"; inHistory: [] }],
      /** until it reads the file again */
      [args: ["closed", "adds two lines, one by one"], expected: { read: "a\none\n"; told: [ChangedSince, "done"]; says: "a\none\nCLASSMATE\nrow 2\n"; inHistory: ["a\none\nrow 1\n"] }],
      /** in a tab: only what the program changed is changed */
      [args: ["open", "adds a line"], expected: { read: "a\none\n"; told: ["done"]; says: "a\none\nCLASSMATE\nrow\n"; inHistory: [] }],
      [args: ["opened since", "adds a line"], expected: { read: "a\none\n"; told: ["done"]; says: "a\none\nCLASSMATE\nrow\n"; inHistory: [] }],
      [args: ["open", "changes a line"], expected: { read: "a\none\n"; told: ["done"]; says: "a\nONE\nCLASSMATE\n"; inHistory: [] }],
      [args: ["open", "writes it back"], expected: { read: "a\none\n"; told: ["done"]; says: "a\none\nCLASSMATE\n"; inHistory: [] }],
      [args: ["open", "adds two lines, one by one"], expected: { read: "a\none\n"; told: ["done", "done"]; says: "a\none\nCLASSMATE\nrow 1\nrow 2\n"; inHistory: [] }],
      /** to ask for its size again is not to read it again */
      [args: ["closed", "looks again, and adds a line"], expected: { read: "a\none\n"; told: [ChangedSince]; says: "a\none\nCLASSMATE\n"; inHistory: ["a\none\nrow\n"] }],
      [args: ["open", "looks again, and adds a line"], expected: { read: "a\none\n"; told: ["done"]; says: "a\none\nCLASSMATE\nrow\n"; inHistory: [] }],
      /** one that never read it has seen what it was at when it first looked, once it had begun */
      [args: ["closed", "writes over it"], expected: { told: [NotRead]; says: "a\none\nCLASSMATE\n"; inHistory: ["over\n"] }],
      [args: ["closed", "looks, and writes over it"], expected: { told: [ChangedSince]; says: "a\none\nCLASSMATE\n"; inHistory: ["over\n"] }],
      [args: ["open", "looks, and writes over it"], expected: { told: ["done"]; says: "over\nCLASSMATE\n"; inHistory: [] }],
      [args: ["closed", "begins, looks, and writes over it twice"], expected: { told: ["done", "done"]; says: "over again\n"; inHistory: [] }],
      /** in a tab whose document isn't here yet, which shows less than the file says */
      [args: ["opening", "adds a line"], expected: { read: "a\none\ntwo\nCLASSMATE\n"; told: ["done"]; says: "a\none\ntwo\nCLASSMATE\nrow\n"; inHistory: [] }],
      [args: ["opening", "looks, and writes over it"], expected: { told: ["done"]; says: "over\n"; inHistory: [] }],
      [args: ["opening", "looks, and writes what its tab shows"], expected: { told: ["done"]; says: "a\none\ntwo\n"; inHistory: [] }],
    ]
  >;
}
