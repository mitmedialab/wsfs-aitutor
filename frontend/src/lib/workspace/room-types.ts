/**
 * What a room (`room.svelte.ts`) is written against and what it answers:
 * the provider it joins Hocuspocus through (`Enter`,
 * `Provider`), this machine's copy (`Persist`) -- and what ended it
 * (`Replacement`). Types only; `room.svelte.ts` re-exports all of them.
 */
import type * as Y from "yjs";

/**
 * A room's connection to Hocuspocus, which has the file's document and merges
 * what people type in it. It connects by itself, whenever it can, and then sees
 * to it that both have what the other has.
 */
export type Provider = {
  /** Whether this document has all that Hocuspocus has, and is connected now. */
  readonly synced: boolean;
  /** Whether Hocuspocus has all that this document has, too. */
  readonly hasAll: boolean;
  destroy: () => void;
  /**
   * Who else is here and where they are pointing: the carets in a code editor
   * (`editors/code/presence.ts`) and the whiteboard's cursors. Never stored.
   */
  awareness?: unknown;
};

/** What a room is told by whoever joined it to Hocuspocus. */
export type Told = {
  /** The file has another document than the one this room is named for, or is no text any more. */
  over: () => void;
  /** The document handed in has all of `version`, since what brought it has been taken in. */
  includes: (version: string) => void;
};

/**
 * Joining the room of that name.
 *
 * The DOCUMENT IS THE ROOM'S, and is handed in rather than taken from the
 * provider: a file is open, and typed in, whether or not it can be joined.
 */
export type Enter = (room: string, doc: Y.Doc, told: Told) => Provider;

/**
 * Keeping documents on THIS MACHINE, so a tab closing does not lose them.
 *
 * Work reaches here the moment it is typed, before anybody else could possibly
 * have it, and it is what makes a crash survivable.
 */
export type Persist = {
  /**
   * Every document of this file that something is kept of here, and isn't known to be
   * elsewhere: more than one if the file was given another. A tab that hasn't heard of
   * that goes on in the first.
   */
  documentsOf: (entry: string) => string[];
  /** What is kept of that `document` is merged into `doc`, and from then on what changes there is kept. */
  keep: (entry: string, document: string, doc: Y.Doc) => Copy;
};
/** This machine's copy of one document, for as long as it is open. */
export type Copy = {
  whenLoaded: Promise<void>;
  stop: () => Promise<void>;
  /**
   * What is in it now is about to be put elsewhere; call what this answers once it is.
   * The document is not among `documentsOf` then, unless something was typed in it since.
   */
  handOver: () => () => void;
};

/** What ended a room that was showing text. */
export type Replacement = {
  /** The mime the file became, or `null` when it was deleted instead. */
  mime: string | null;
};
