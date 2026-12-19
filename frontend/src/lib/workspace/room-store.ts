/**
 * A room's text written back to its file, or kept where it cannot be lost
 * when the room may not write it: what `Room.send` does, what follows a
 * store that was refused, and the drafts a room reaching nobody makes, told
 * to the server once their work has gone out.
 *
 * One per room, made by the room (`room.svelte.ts`). It keeps its own
 * bookkeeping -- the drafts waiting, the refusals in a row -- and reads and
 * sets only what the room shows anybody: its entry, text and document, the
 * host and workspace it is held by, `trouble`, `replacement` and `base`.
 */
import * as Y from "yjs";

import type { contract } from "../wsfs";
import type { Room } from "./room.svelte";
import type { HeldWrite, OutgoingWrite } from "./room-types";

/** How long after a refused store to look again, in ms -- times how many refusals in a row. */
const AFTER_REFUSAL = 400;
/** Refusals in a row before leaving it to the next edit. */
const REFUSALS = 5;

/** One room's storing. See `Room.send` and `Room.store`. */
export class RoomStore {
  constructor(readonly room: Room) {}

  /**
   * Drafts made because this room was reaching nobody.
   *
   * Held until the work in them has gone out, which is the same predicate
   * that made them, flipped. NOT the drafts made because the file stopped
   * being this room's text -- that work never got out and never will, and
   * saying otherwise would hide the one thing worth reporting.
   */
  #pendingDrafts: contract.Transaction[] = [];

  /** What `Room.send` does. */
  send(): OutgoingWrite {
    const trouble = this.room.trouble;
    if (trouble !== undefined) return this.#keepAsDraft(trouble.message);

    /**
     * Marked as the room's own. The host moves the room's standing in the
     * same request that lands the write, so a settle arriving before the
     * note below cannot carry this text back into a document that already
     * has it -- which is how a line came to be said twice.
     */
    const { transaction, settled } = this.room.rooms.workspace.writeShared(
      this.room.entry,
      this.room.text.toString(),
      undefined,
      { inRoom: true },
    );

    /**
     * Taken back here rather than by whoever awaits, so that a caller which
     * never awaits at all still leaves the bookkeeping straight. A refusal
     * never became content, so nothing about the room's base changed.
     */
    void settled.then(
      (answer) => {
        if (answer.rejected) return void this.#retryAfterRefusal();
        this.#refusals = 0;
        this.room.base = transaction;
        // No `markStored` note: the host moved the room's standing in the
        // request that landed the write, whether `/transactions` or a
        // reconnect's Initialize did (`wsfs/main.py` `_room_holds`).
      },
      // Never answered: its bytes were lost on this machine. The room still holds the text, so it is stored again.
      () => void this.#retryAfterRefusal(),
    );
    return { held: false, transaction, settled };
  }

  /**
   * A store refused, almost always because somebody else's landed first.
   *
   * WHOEVER MADE AN EDIT STORES IT: that is the whole rule by which work
   * here reaches the file, and a refusal is where it broke. Two people
   * storing at once, one is refused -- and the winner's text need not hold
   * the loser's latest edit, since the winner waited for its OWN work to
   * reach the room, not for anybody else's. Nobody else was going to store
   * it, so the file stayed one edit behind every screen until somebody typed
   * again (the beat storms' "the file is missing a step every tab shows").
   *
   * So, a moment later -- the winner's version has reached this client by
   * then -- the file is read again and the room stored if it says something
   * the file does not. A few refusals in a row is somebody else storing
   * continuously, whose stores carry this work anyway; past that, the next
   * edit here stores as usual.
   */
  #refusals = 0;
  async #retryAfterRefusal(): Promise<void> {
    if ((this.#refusals += 1) > REFUSALS) return;
    await new Promise((resolve) => setTimeout(resolve, AFTER_REFUSAL * this.#refusals));
    if (this.room.replacement !== undefined) return;
    await this.room.storeWhatNobodyStored().catch(() => undefined);
  }

  /**
   * Text nobody else has, put somewhere it cannot be lost.
   *
   * Not the file's content, because the others have not been shown it: making
   * it the file would either drop it -- their next store would not contain it
   * -- or have the server carry it into their documents, where this client's
   * own copy would arrive and say it twice.
   */
  #keepAsDraft(why: string): HeldWrite {
    const { transaction, settled } = this.room.rooms.workspace.keep(
      this.room.entry,
      this.room.text.toString(),
    );
    if (this.room.replacement === undefined) {
      this.#pendingDrafts.push(transaction);
      void this.#carryThroughHost();
    }
    return { held: true, why, draft: transaction, settled };
  }

  /**
   * Ask the host to put what this document holds into the room.
   *
   * Losing the collaboration server should not mean losing collaboration --
   * only losing the direct route to it. Sent as an update rather than as
   * text, so it merges exactly once however many ways it arrives, including
   * this client's own connection when that comes back.
   */
  async #carryThroughHost(): Promise<void> {
    if (this.room.replacement !== undefined) return;
    try {
      await this.room.rooms.host.handOver(this.room.entry, Y.encodeStateAsUpdate(this.room.doc));
    } catch {
      /**
       * BEST EFFORT, and nothing is lost when it fails.
       *
       * This is the route round a collaboration server this client cannot
       * reach. When the HOST cannot be reached either there is no route left
       * -- and the work is already where it needs to be: in the document, and
       * in the draft that was just kept. It goes when a connection comes
       * back, by whichever road returns first.
       *
       * Uncaught, this was an unhandled rejection every time a client lost
       * both at once, which is not a rare pairing: they are usually the same
       * network.
       */
    }
  }

  /**
   * The work these drafts hold has reached everybody else.
   *
   * Told to the server rather than remembered here: the case worth reporting
   * is a machine that never comes back, and a note kept only on that machine
   * goes with it.
   */
  async clearDrafts(): Promise<void> {
    if (this.#pendingDrafts.length === 0) return;
    const batch = this.#pendingDrafts;
    this.#pendingDrafts = [];
    await this.room.rooms.workspace.clearDrafts(batch);
  }

  /**
   * What `Room.standDown` keeps before the room goes quiet: the text it was
   * showing, as a draft, or `null` when it was showing nothing.
   */
  async keepWhatWasShowing(): Promise<contract.Transaction | null> {
    const shownText = this.room.text.toString();
    if (shownText.length === 0) return null;
    const { transaction, settled } = this.room.rooms.workspace.keep(
      this.room.entry,
      shownText,
    );
    await settled;
    return transaction;
  }
}
