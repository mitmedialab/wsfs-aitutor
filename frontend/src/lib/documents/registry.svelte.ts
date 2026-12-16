/**
 * The structured documents open right now -- a deck, a beat, a notebook, a
 * JSON file -- for the tutor, as `whiteboard/registry.svelte.ts` is for boards.
 *
 * The point of all of them: a person works in whatever editor suits them,
 * and the tutor works on THE SAME DOCUMENT as text, which models are good
 * at. So every handle gives the tutor three things --
 *
 *   text      the file's JSON, exactly as it is now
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
import type { DocEdit } from "../json/document";

export type Edited = { ok: boolean; said: string[] };

export type DocumentHandle = {
  entry: string;
  path: string;
  /** `cards`, `beat`, `notebook`, `json`: what the tutor is told the document is. */
  format: string;
  text: () => string;
  describe: () => string;
  picture: () => Promise<Blob | undefined>;
  edit: (edits: DocEdit[]) => Edited | Promise<Edited>;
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
 * as the text the edits were worked out from (`JsonDocument.edit`'s `seen`).
 */
export const readThenEdit = <
  H extends Omit<DocumentHandle, "edit"> & { edit: (edits: DocEdit[], seen: string | undefined) => Edited | Promise<Edited> },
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

class Documents {
  #open = $state<{ handle: DocumentHandle; active: number }[]>([]);

  /** Every open document, most recently used first. */
  get all(): DocumentHandle[] {
    return [...this.#open].sort((a, b) => b.active - a.active).map(({ handle }) => handle);
  }

  /** The document the person is working on: the one they touched last. */
  get current(): DocumentHandle | undefined {
    return this.all[0];
  }

  /** One by its file, or by a path's end when the tutor names it loosely. */
  find(path: string | undefined): DocumentHandle | undefined {
    if (!path) return this.current;
    return this.all.find((one) => one.path === path) ?? this.all.find((one) => one.path.endsWith(path));
  }

  /*
   * These are called from effects and lifecycle callbacks, and read the list
   * they write: untracked, or an effect that registers a document would
   * depend on the list and run again for ever.
   */
  opened(handle: DocumentHandle) {
    const now = untrack(() => this.#open);
    this.#open = [...now.filter((o) => o.handle.entry !== handle.entry), { handle, active: Date.now() }];
  }

  touched(entry: string) {
    const held = untrack(() => this.#open.find((o) => o.handle.entry === entry));
    if (held) held.active = Date.now();
  }

  closed(entry: string, handle?: DocumentHandle) {
    // Only this handle: a panel remounted for the same file has registered its own by now.
    const now = untrack(() => this.#open);
    this.#open = now.filter((o) => o.handle.entry !== entry || (handle !== undefined && o.handle !== handle));
  }
}

export const documents = new Documents();

// For browser checks and agents driving the app: what the tutor would be shown. Development only.
if (import.meta.env?.DEV && typeof window !== "undefined") (window as unknown as { __documents: Documents }).__documents = documents;

/** A picture of an element as the person sees it. */
export const pictureOf = async (element: HTMLElement | undefined): Promise<Blob | undefined> => {
  if (!element) return undefined;
  try {
    const { toBlob } = await import("html-to-image");
    return (await toBlob(element, { pixelRatio: 1, cacheBust: false, backgroundColor: "#ffffff" })) ?? undefined;
  } catch {
    return undefined;
  }
};
