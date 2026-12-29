/**
 * Writes that reach a file somebody has open: what the editor's file
 * provider and the kernels' filesystem see in place of the workspace.
 *
 * A file open in a tab is the shared text in its room, not what the server
 * last stored. So a read answers from the room, a write goes into it (and is
 * stored from there). Anything not open falls through to the workspace, and so
 * do bytes: no text can take them, and the room hears of them as it does of
 * anybody's (`Room.hear`). So does a file that bytes were written over while it is
 * open: what its tab still shows is no longer the file.
 * `Workspace.svelte` hands the one it builds to the editor (`provider`) and
 * to both kernels (`kernels.ts`).
 */
import { lineFeeds } from "../line-ends";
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
    if (sharedText?.room?.replacement === undefined) return sharedText?.source;
  },
  put: (path, value) => {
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
     * in it: it is a copy of what this panel is holding. A write that
     * says something new -- a script's, an assistant's -- is not this,
     * and goes on down. Nor is one that says the same with other line
     * ends: a document has line feeds, whatever its file has.
     */
    if (sharedText !== undefined && lineFeeds(value) === lineFeeds(sharedText.source))
      return true;
    /**
     * With no document yet there is nothing to put it in. It is written the
     * ordinary way, and comes with the document. So is what a program of
     * somebody who may only read the file writes: the server refuses it, and
     * in the room it would look written to them.
     */
    const room = sharedText?.room;
    if (room === undefined || file?.readonly) return false;

    // Only if it actually said something new. The editor writes what it
    // is showing back through here as it opens a file, and storing that
    // would be a version identical to the one before it -- which is waste
    // at best, and at worst a second write racing the first with the same
    // token to present.
    if (become(room.text, value)) void sharedText?.store("write").catch(() => undefined);
    return true;
  },
});

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `override.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { writeFromAProgram, writeFromAReadersProgram, writeOverAnOpenFileOfBytes } from "./override.harness";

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
}
