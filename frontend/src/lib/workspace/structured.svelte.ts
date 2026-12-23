/**
 * What an open file's panel does for text that is more than text: a JSON
 * file, and a file drawn by an editor of its own (a board, a notebook, a
 * deck).
 *
 * `settleJson` settles a JSON file's conflicts and offers it to the tutor
 * as a document; `storeLocalWrites` stores every write this tab makes into
 * a drawn file's shared text. Both are effects that `FileView.svelte` starts
 * as it is set up, over the `OpenFile` it shows (`open-file.svelte.ts`).
 */
import type { Dialect } from "../json/dialect";
import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../documents/registry.svelte";
import type { OpenFile } from "./open-file.svelte";

/**
 * Conflicts in a JSON file settle themselves on every client that may
 * write it, tree or no tree (`lib/json/settle.ts`).
 *
 * Only once its room is ready, and never in a read-only file. Call it while
 * the component is being set up.
 */
export const settleJson = ({
  openFile,
  dialect,
  panel,
}: {
  /** The file the panel shows, read afresh each time. */
  openFile: () => OpenFile;
  /** Which JSON it is, by its name; undefined for any other file. */
  dialect: () => Dialect | undefined;
  /** The panel, for the tutor's picture of it and for noticing it is in use. */
  panel: () => HTMLElement | undefined;
}) => {
  $effect(() => {
    const room = openFile().sharedText?.room;
    const now = dialect();
    if (now === undefined || !room?.ready || openFile().readonly) return;
    /** Read now, so the effect runs again when the panel's element arrives. */
    const element = panel();
    /**
     * THE JSON ENGINE IS LOADED HERE, the first time a JSON file opens, not
     * with the page (`lib/json` is a large part of the
     * page, which in a programming course may never open one). Until it is in, nothing
     * settles; a peer's settle reaches this text through the room meanwhile.
     */
    let stopped = false;
    let stop: (() => void) | undefined;
    void Promise.all([import("../json/settling"), import("../json/document")]).then(
      ([{ settlerFor }, { JsonDocument, PLAIN_FORMAT, describeJson }]) => {
        if (stopped) return;
        const settler = settlerFor(room.text, now, () => openFile().sharedText?.reportWrite());
        /**
         * And the tutor may read and edit it, by path, as it can a deck or a
         * notebook (`lib/documents`). Its own document, which does not settle:
         * the settler above does.
         */
        const asText = now === "json" ? new JsonDocument(room.text, PLAIN_FORMAT, { settle: false, onWrite: () => openFile().sharedText?.reportWrite() }) : undefined;
        const handle: DocumentHandle | undefined = asText && readThenEdit({
          entry: openFile().id,
          path: openFile().path,
          format: "json",
          text: () => room.text.toString(),
          describe: () => describeJson(asText),
          picture: () => pictureOf(panel()),
          edit: (edits, seenVersion) => asText.edit(edits, "tutor", seenVersion),
        });
        if (handle) documents.register(handle);
        const markActive = () => handle && documents.markActive(handle.entry);
        element?.addEventListener("pointerdown", markActive, true);
        element?.addEventListener("focusin", markActive, true);
        stop = () => {
          settler.destroy();
          element?.removeEventListener("pointerdown", markActive, true);
          element?.removeEventListener("focusin", markActive, true);
          if (handle) documents.unregister(handle.entry, handle);
          asText?.destroy();
        };
      },
    );
    return () => {
      stopped = true;
      stop?.();
    };
  });
};

/**
 * A FILE DRAWN BY AN EDITOR OF ITS OWN is written from two places at once
 * -- its editor and the text beside it -- and every local write into its
 * shared text is stored, whoever made it. Typing in Monaco is stored
 * through `UserEdits` and the editors call `onWrite` themselves; this is the
 * net under both, because an edit in the text beside a beat was seen
 * reaching the other tab and NOT being stored until this tab's next write.
 * A peer's edit arrives in a transaction that is not local, and is theirs
 * to store. `reportWrite` is debounced, so being told twice costs nothing.
 *
 * Call it while the component is being set up.
 */
export const storeLocalWrites = ({
  openFile,
  visual,
}: {
  /** The file the panel shows, read afresh each time. */
  openFile: () => OpenFile;
  /** Whether the file is drawn by an editor of its own, read afresh each time. Nothing happens if not. */
  visual: () => boolean;
}) => {
  $effect(() => {
    const room = openFile().sharedText?.room;
    if (!visual() || !room?.ready || openFile().readonly) return;
    const text = room.text;
    const storeLocalWrite = (_event: unknown, transaction: { local: boolean }) => {
      if (transaction.local) openFile().sharedText?.reportWrite();
    };
    text.observe(storeLocalWrite);
    return () => text.unobserve(storeLocalWrite);
  });
};
