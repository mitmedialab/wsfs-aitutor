/**
 * What a room (`room.svelte.ts`) is written against and what it answers:
 * the provider it joins the collaboration service through (`Enter`,
 * `Provider`), the host that keeps rooms (`Host`), this machine's copy
 * (`Persist`) -- and why it is not writing its file back (`Trouble`), what
 * ended it (`Replacement`), and what a store came to (`HeldWrite`, `OutgoingWrite`,
 * `WriteResult`). Types only; `room.svelte.ts` re-exports all of them.
 */
import type * as Y from "yjs";

import type { contract } from "../wsfs";

/** What a room needs a provider to be able to do. */
export type Provider = {
  readonly synced: boolean;
  once: (event: "synced", handler: () => void) => void;
  /** Calls back whenever `ahead` may have changed. Returns an unsubscribe. */
  watch: (onChange: () => void) => () => void;
  /**
   * Whether this client is holding changes the server has not confirmed.
   *
   * The question a store turns on. Being
   * BEHIND -- missing somebody else's typing -- is harmless and is not this.
   */
  ahead: () => boolean;
  /** Settles once nothing this client holds is still on its way. */
  waitForHandOver: () => Promise<void>;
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
 */
export type Enter = (
  entry: string,
  doc: Y.Doc,
) => { provider: Provider; leave: () => void };

/** What a room asks of the host that keeps it. */
export type Host = {
  /**
   * Make this entry's room exist and say what the file says, and answer where
   * it now stands.
   *
   * Where it stands is the host's to keep, not the document's: in the
   * document, advancing it is a write, so one person saving would cost a
   * round trip to the collaboration server for every client that heard.
   */
  settle: (entry: string) => Promise<string | null>;

  /**
   * `settle`, for a room about to be joined: the host reads the room itself,
   * and puts back what the service lost of it. Every join asks for this
   * first, and nothing else does.
   */
  open: (entry: string) => Promise<string | null>;

  /**
   * Whether the room has all that its file says, by reading it. Asked by a
   * member about to store a text it did not type: false while the browser that
   * stored the file last has still to bring the room what it stored.
   */
  isWhole: (entry: string) => Promise<boolean>;

  /**
   * A member of this room wrote the file, so the room already holds the text.
   * Nothing calls it: a store says so itself (`inRoom`, in `RoomStore.send`).
   */
  markStored: (entry: string, version: string) => Promise<void>;

  /**
   * Put this client's own update into the room for it.
   *
   * The one thing a client cannot do for itself when it can reach the host
   * and not the collaboration server, and losing that connection should cost
   * the direct route to everybody else rather than everybody else.
   * `keepalive` sends it so that it outlives the page.
   */
  handOver: (entry: string, update: Uint8Array, options?: { keepalive?: boolean }) => Promise<void>;
};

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
  /** The page is going: keep `update`, what nobody else has yet, before this returns. */
  keepAsThePageGoes?: (update: Uint8Array) => void;
};

/**
 * Why a room is not writing its file back, when it is not.
 *
 * One statement of the rule, read by the thing that decides and by the thing
 * that tells the person -- the decision and its explanation drifting apart is
 * how a user ends up looking at a banner that is no longer true.
 */
export type Trouble = {
  /** What to tell the person at the keyboard. */
  message: string;
  /**
   * Whether this passes on its own.
   *
   * True for everything that is a connection: the work is kept, and it
   * becomes the file when the room comes back. False when the file stopped
   * being this room's text, which nothing here undoes.
   */
  passing: boolean;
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

/**
 * Why a room out of touch did not write the file back, and where the work went.
 *
 * Held from the FILE, not from the server: the text is recorded as a draft, so
 * it is durable and recoverable the moment it is typed. Nothing is waiting to
 * be retried.
 */
export type HeldWrite = {
  held: true;
  why: string;
  /** The draft the text went into, or `null` when there was no text to keep. */
  draft: contract.Transaction | null;
  /**
   * The draft reaching the server, for a caller that needs it to have.
   *
   * Named alongside the transaction rather than awaited before returning it,
   * because `send` answers synchronously -- a caller describing what the user
   * is looking at needs the id at the moment it asks. `store` waits.
   */
  settled: Promise<contract.Response> | null;
};

/**
 * A write on its way, named before it is answered.
 *
 * The transaction is known SYNCHRONOUSLY, because a caller describing what the
 * user is looking at needs it at the moment it asks -- waiting on the answer
 * would describe a later moment than the one it was asked about.
 */
export type OutgoingWrite =
  | HeldWrite
  | {
      held: false;
      transaction: contract.Transaction;
      settled: Promise<contract.Response>;
    };

/** The same write, once the server has ruled on it. */
export type WriteResult =
  | HeldWrite
  | { held: false; transaction: contract.Transaction; rejected: boolean };
