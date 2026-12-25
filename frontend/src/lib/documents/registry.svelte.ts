/**
 * The structured documents open right now -- a deck, a beat, a notebook, a
 * whiteboard, a JSON file -- for the tutor.
 *
 * The point of all of them: a person works in whatever editor suits them,
 * and the tutor works on THE SAME DOCUMENT as text, which models are good
 * at. So every handle gives the tutor three things --
 *
 *   text      the file's JSON, exactly as it is now (a whiteboard's is a list
 *             of its items: its file is the drawing tool's own records)
 *   describe  the document as a reader takes it in: what a person would say
 *             is on screen, in words
 *   picture   what the person actually sees, as an image
 *
 * -- and one way to change it, `edit`, by path, through the same model the
 * editor writes through, so the tutor's changes merge with somebody typing
 * exactly as a second person's would, and can be taken back on their own.
 *
 * Free of any editor at runtime, so the chat can import it cheaply.
 */
import { untrack } from "svelte";
import type { Item as BoardItem } from "../editors/whiteboard/operations";
import type { DocEdit } from "../json/document";

/**
 * What came of a {@link DocumentHandle.edit}: `ok` when every edit was done,
 * and one line per edit, in order, saying it was done or why not
 * (`set cards[2].back: done`). The lines go back to the tutor as they are,
 * then the whole document as it now is -- or `now`, when only the parts that
 * changed are worth saying.
 */
export type EditResult = { ok: boolean; messages: string[]; now?: string };

/**
 * One open document, as the tutor reaches it: registered with
 * {@link documents} by the editor showing it, for as long as it is shown.
 */
export type DocumentHandle = {
  /** The open file's id: one handle per file, the latest registered wins. */
  entry: string;
  /** The file's path in the workspace, by which the tutor's tools find it (`findHandle` in `screen-files.ts`). */
  path: string;
  /** `cards`, `beat`, `notebook`, `board`, `circuit`, `molecule`, `reading`, `matrix`, `json`: what the tutor is told the document is. */
  format: string;
  /** The file's JSON, exactly as it is now. */
  text: () => string;
  /** The document in words, as its editor shows it: what a person would say is on screen. Empty when `text` says it all. */
  describe: () => string;
  /** What the person sees, as a PNG; `undefined` when it cannot be drawn. Never rejects. */
  picture: () => Promise<Blob | undefined>;
  /**
   * Changes by path (`cards[2].back`), carried out through the editor's own
   * model, so they merge with the person's typing as a second person's
   * would. Made with {@link readThenEdit}, the paths mean the text `text()`
   * last returned.
   */
  edit: (edits: DocEdit[]) => EditResult | Promise<EditResult>;
  /** Why these edits could not be made, asked before the person is offered them: the tutor can put them right. */
  problemWith?: (edits: DocEdit[]) => string | undefined;
  /**
   * A mark of what these edits would write over, as it is now, for a card
   * that offers them to keep: once it is something else, the card no longer applies.
   * Without one, `edit` merges with whatever was done since ({@link readThenEdit}).
   */
  stampOf?: (edits: DocEdit[]) => Promise<string>;
  /** On a whiteboard: put something from the chat on it, as the person's own. */
  addItem?: (item: BoardItem) => Promise<unknown>;
};

/**
 * A handle whose edits are taken as meaning the text it last handed out.
 *
 * The tutor reads a document (`text`), thinks for a while, and edits it --
 * and in between, people go on working. An edit meant for the text as the
 * tutor read it, taken as meaning the text as it is now, writes over what
 * they did: a field the tutor rewrites loses what a student typed into it,
 * and `cards[2]` is another card once one has been added in front of it. So
 * what a handle last said the text was is remembered, and given to `edit`
 * as the text the edits were worked out from (`JsonDocument.edit`'s `lastRead`).
 */
export const readThenEdit = <
  H extends Omit<DocumentHandle, "edit"> & { edit: (edits: DocEdit[], lastRead: string | undefined) => EditResult | Promise<EditResult> },
>(
  handle: H,
): Omit<H, "edit" | "text"> & DocumentHandle => {
  let read: string | undefined;
  return {
    ...handle,
    text: () => (read = handle.text()),
    edit: (edits) => handle.edit(edits, read),
  };
};

/** The open documents, most recently used first. Use the one instance, {@link documents}. */
class Documents {
  /** Raw, so a handle is held as the editor gave it and `unregister` can tell it apart. */
  #open = $state.raw<{ handle: DocumentHandle; active: number }[]>([]);

  /** Every open document, most recently used first. */
  get all(): DocumentHandle[] {
    return [...this.#open].sort((a, b) => b.active - a.active).map(({ handle }) => handle);
  }

  /** The document the person is working on: the one they touched last. For the browser checks, as `find` is. */
  get current(): DocumentHandle | undefined {
    return this.all[0];
  }

  /**
   * One by its path, else by the end of its path when the tutor names it
   * loosely (`deck.cards` for `week-1/deck.cards`); with no path, the
   * current one. The most recently used wins among several that match.
   */
  find(path: string | undefined): DocumentHandle | undefined {
    if (!path) return this.current;
    return this.all.find((one) => one.path === path) ?? this.all.find((one) => one.path.endsWith(path));
  }

  /*
   * These are called from effects and lifecycle callbacks, and read the list
   * they write: untracked, or an effect that registers a document would
   * depend on the list and run again for ever.
   */

  /** Register a document as open and the most recently used, in place of any earlier handle for its file. */
  register(handle: DocumentHandle) {
    const now = untrack(() => this.#open);
    this.#open = [...now.filter((o) => o.handle.entry !== handle.entry), { handle, active: Date.now() }];
  }

  /** Mark a document as the one the person is working on now (a press or focus in its editor). */
  markActive(entry: string) {
    const now = untrack(() => this.#open);
    if (!now.some((o) => o.handle.entry === entry)) return;
    const at = Date.now();
    this.#open = now.map((o) => (o.handle.entry === entry ? { ...o, active: at } : o));
  }

  /** Follow a file that was renamed or moved while open: its editor stays, and so does its handle. */
  rename(entry: string, path: string) {
    const now = untrack(() => this.#open);
    const renamed = now.find((o) => o.handle.entry === entry);
    if (!renamed || renamed.handle.path === path) return;
    renamed.handle.path = path;
    this.#open = [...now];
  }

  /**
   * Forget a document. Given `handle`, only that handle goes: a panel
   * remounted for the same file has registered its own by then, and keeps it.
   */
  unregister(entry: string, handle?: DocumentHandle) {
    const now = untrack(() => this.#open);
    this.#open = now.filter((o) => o.handle.entry !== entry || (handle !== undefined && o.handle !== handle));
  }
}

/** The structured documents open in this tab, for the tutor. See {@link Documents}. */
export const documents = new Documents();

// For browser checks and agents driving the app: what the tutor would be shown. Development only.
if (import.meta.env?.DEV && typeof window !== "undefined") (window as unknown as { __documents: Documents }).__documents = documents;

/**
 * A picture of an element as the person sees it, as a PNG on white; for a
 * handle's `picture`. `undefined` when there is no element or it cannot be
 * drawn. Never rejects. Loads `html-to-image` the first time.
 */
export const pictureOf = async (element: HTMLElement | undefined): Promise<Blob | undefined> => {
  if (!element) return undefined;
  try {
    const { toBlob } = await import("html-to-image");
    return (await toBlob(element, { pixelRatio: 1, cacheBust: false, backgroundColor: "#ffffff" })) ?? undefined;
  } catch {
    return undefined;
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { closeByEntry, closeWithItsHandle, registerThenFind, renameWhileOpen, remountPanel, editBeforeAndAfterRead, registerThenMarkActive } from "./registry.harness";

declare namespace documents {
  /** the most recently opened or touched document is the current one, and first in the list */
  export type MostRecentFirst = Table<
    typeof registerThenMarkActive,
    [
      [args: [paths: ["a.cards", "b.beat"], activePaths: []], expected: { all: ["b.beat", "a.cards"]; current: "b.beat" }],
      [args: [paths: ["a.cards", "b.beat"], activePaths: ["a.cards"]], expected: { all: ["a.cards", "b.beat"]; current: "a.cards" }],
      /** opening a file again is not a second document */
      [args: [paths: ["a.cards", "b.beat", "a.cards"], activePaths: []], expected: { all: ["a.cards", "b.beat"]; current: "a.cards" }],
      [args: [paths: [], activePaths: []], expected: { all: []; current: null }],
    ]
  >;

  /** closing with the old handle, after a remount registered a new one, keeps the new one */
  export type Remount = Expect<Invoke<typeof remountPanel, []>, "=", { open: 1; current: "the new panel's" }>;

  /** an editor closing with the handle it registered takes it away */
  export type CloseWithItsHandle = Expect<Invoke<typeof closeWithItsHandle, []>, "=", 0>;

  /** a file renamed while open is found by its new path only, and still closes with its handle */
  export type Rename = Expect<Invoke<typeof renameWhileOpen, []>, "=", { byOldPath: null; byNewPath: "week-2/deck.cards"; openAfterClosing: 0 }>;

  /** closing by the file's id alone forgets that file, whatever registered it */
  export type CloseByEntry = Expect<Invoke<typeof closeByEntry, []>, "=", ["song.beat"]>;

  /** found by its path, else by its path's end, else the current one when none is named */
  export type Find = Table<
    typeof registerThenFind,
    [
      [args: [paths: ["week-1/deck.cards"], requestedPath: "week-1/deck.cards"], expected: "week-1/deck.cards"],
      [args: [paths: ["week-1/deck.cards"], requestedPath: "deck.cards"], expected: "week-1/deck.cards"],
      /** a whole path that matches beats a more recent one that only ends the same way */
      [args: [paths: ["deck.cards", "week-1/deck.cards"], requestedPath: "deck.cards"], expected: "deck.cards"],
      /** among several ends that match, the most recently used */
      [args: [paths: ["a/deck.cards", "b/deck.cards"], requestedPath: "deck.cards"], expected: "b/deck.cards"],
      [args: [paths: ["song.beat", "deck.cards"], requestedPath: null], expected: "deck.cards"],
      [args: [paths: ["deck.cards"], requestedPath: "song.beat"], expected: null],
    ]
  >;
}

declare namespace readThenEdit {
  /** edits are worked out from the text last handed out, not the text now; none before a read */
  export type SeenIsWhatWasRead = Expect<Invoke<typeof editBeforeAndAfterRead, []>, "=", [null, '{"title":"read"}']>;
}
