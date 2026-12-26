/**
 * What a room (`room.svelte.ts`) is written against and what it answers:
 * the provider it joins the collaboration service through (`Enter`,
 * `Provider`), this machine's copy (`Persist`) -- and what ended it
 * (`Replacement`). Types only; `room.svelte.ts` re-exports all of them.
 */
import type * as Y from "yjs";

/**
 * What a room needs of the service that carries typing between browsers: that
 * it connects by itself, whenever it can, and then sees to it that the document
 * and the service's have what the other has.
 */
export type Provider = {
  /** Whether this document has all the room's, and is connected to it now. */
  readonly synced: boolean;
  destroy: () => void;
  /**
   * Who else is here and where they are pointing, when the provider carries
   * it -- the carets in a code editor (`editors/code/presence.ts`) and the
   * whiteboard's cursors ride on this. Never stored.
   */
  awareness?: unknown;
};

/**
 * Joining the room of that name.
 *
 * The DOCUMENT IS THE ROOM'S, and is handed in rather than taken from the
 * provider: a file is open, and typed in, whether or not it can be joined, and
 * what was typed is still being kept on this machine as the provider goes. A room
 * joins once, and the provider makes a connection that was lost again by itself.
 *
 * `readonly`: this person may not change the file, and the service takes
 * nothing from them.
 */
export type Enter = (
  room: string,
  doc: Y.Doc,
  readonly: boolean,
) => { provider: Provider; leave: () => void };

/**
 * Keeping documents on THIS MACHINE, so a tab closing does not lose them.
 *
 * The rung below the room. Work reaches here the moment it is typed, before
 * anybody else could possibly have it, and it is what makes a crash survivable.
 */
export type Persist = {
  /** Which document of this file was kept here last, if one was. */
  documentOf: (entry: string) => string | undefined;
  /** What is kept of that `document` is merged into `doc`, and from then on what changes there is kept. */
  keep: (entry: string, document: string, doc: Y.Doc) => Copy;
};
/** This machine's copy of one document, for as long as it is open. */
export type Copy = {
  whenLoaded: Promise<void>;
  stop: () => Promise<void>;
};

/** What ended a room that was showing text. */
export type Replacement = {
  /** The mime the file became, or `null` when it was deleted instead. */
  mime: string | null;
};
