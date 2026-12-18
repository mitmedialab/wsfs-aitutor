/**
 * What an open file's panel does for text that is more than text: a JSON
 * file, and a file drawn by an editor of its own (a board, a notebook, a
 * deck).
 *
 * `settlingJson` settles a JSON file's conflicts and offers it to the tutor
 * as a document; `storingLocalWrites` stores every write this tab makes into
 * a drawn file's shared text. Both are effects that `FileView.svelte` starts
 * as it is set up, over the `OpenFile` it shows (`open-file.svelte.ts`).
 */
import type { Dialect } from "../json";
import { settlerFor } from "../json";
import { JsonDocument, PLAIN_FORMAT, describeJson } from "../json/document";
import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../documents/registry.svelte";
import type { OpenFile } from "./open-file.svelte";

/**
 * Conflicts in a JSON file settle themselves on every client that may
 * write it, tree or no tree (`lib/json/settle.ts`).
 *
 * Only once its room is ready, and never in a read-only file. Call it while
 * the component is being set up.
 */
export const settlingJson = ({
  opened,
  dialect,
  panel,
}: {
  /** The file the panel shows, read afresh each time. */
  opened: () => OpenFile;
  /** Which JSON it is, by its name; undefined for any other file. */
  dialect: () => Dialect | undefined;
  /** The panel, for the tutor's picture of it and for noticing it is in use. */
  panel: () => HTMLElement | undefined;
}) => {
  $effect(() => {
    const room = opened().sharedText?.shared;
    const now = dialect();
    if (now === undefined || !room?.ready || opened().readonly) return;
    const settler = settlerFor(room.text, now, () => opened().sharedText?.wrote());
    /**
     * And the tutor may read and edit it, by path, as it can a deck or a
     * notebook (`lib/documents`). Its own document, which does not settle:
     * the settler above does.
     */
    const asText = now === "json" ? new JsonDocument(room.text, PLAIN_FORMAT, { settle: false, onWrite: () => opened().sharedText?.wrote() }) : undefined;
    const handle: DocumentHandle | undefined = asText && readThenEdit({
      entry: opened().id,
      path: opened().path,
      format: "json",
      text: () => room.text.toString(),
      describe: () => describeJson(asText),
      picture: () => pictureOf(panel()),
      edit: (edits, seenVersion) => asText.edit(edits, "tutor", seenVersion),
    });
    if (handle) documents.register(handle);
    const touched = () => handle && documents.markActive(handle.entry);
    panel()?.addEventListener("pointerdown", touched, true);
    panel()?.addEventListener("focusin", touched, true);
    return () => {
      settler.destroy();
      panel()?.removeEventListener("pointerdown", touched, true);
      panel()?.removeEventListener("focusin", touched, true);
      if (handle) documents.unregister(handle.entry, handle);
      asText?.destroy();
    };
  });
};

/**
 * A FILE DRAWN BY AN EDITOR OF ITS OWN is written from two places at once
 * -- its editor and the text beside it -- and every local write into its
 * shared text is stored, whoever made it. Typing in Monaco is stored
 * through `UserEdits` and the editors call `wrote` themselves; this is the
 * net under both, because an edit in the text beside a beat was seen
 * reaching the other tab and NOT being stored until this tab's next write.
 * A peer's edit arrives in a transaction that is not local, and is theirs
 * to store. `wrote` is debounced, so being told twice costs nothing.
 *
 * Call it while the component is being set up.
 */
export const storingLocalWrites = ({
  opened,
  visual,
}: {
  /** The file the panel shows, read afresh each time. */
  opened: () => OpenFile;
  /** Whether the file is drawn by an editor of its own, read afresh each time. Nothing happens if not. */
  visual: () => boolean;
}) => {
  $effect(() => {
    const room = opened().sharedText?.shared;
    if (!visual() || !room?.ready || opened().readonly) return;
    const text = room.text;
    const stored = (_event: unknown, transaction: { local: boolean }) => {
      if (transaction.local) opened().sharedText?.wrote();
    };
    text.observe(stored);
    return () => text.unobserve(stored);
  });
};
