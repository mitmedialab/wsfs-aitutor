/**
 * What a room (`room.svelte.ts`) is written against and what it answers:
 * the provider it joins the collaboration service through (`Enter`,
 * `Provider`), this machine's copy (`Persist`) -- and what ended it
 * (`Replacement`). Types only; `room.svelte.ts` re-exports all of them.
 */
import type * as Y from "yjs";

import type { contract } from "../wsfs";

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
 * Joining the shared document for one entry.
 *
 * The DOCUMENT IS THE ROOM'S, and is handed in rather than taken from the
 * provider. A room outlives its providers -- that is what makes a network
 * lapse survivable -- so a document owned by the provider would be thrown away
 * with it, taking everything typed during the lapse.
 *
 * `readonly`: this person may not change the file, and the service takes
 * nothing from them.
 */
export type Enter = (
  entry: string,
  doc: Y.Doc,
  readonly: boolean,
) => { provider: Provider; leave: () => void };

/**
 * Keeping this document on THIS MACHINE, so a tab closing does not lose it.
 *
 * The rung below the room. Work reaches here the moment it is typed, before
 * anybody else could possibly have it, and it is what makes a crash survivable.
 */
export type Persist = (
  entry: string,
  doc: Y.Doc,
) => {
  whenLoaded: Promise<void>;
  stop: () => Promise<void>;
};

/** What ended a room that was showing text. */
export type Replacement = {
  entry: string;
  at: contract.Version;
  /** The mime the file became, or `null` when it was deleted instead. */
  mime: string | null;
  /** Where the text it was showing went, so that it is not lost with the room. */
  keptTransaction: contract.Transaction | null;
};
