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
import { Refusal } from "../wsfs/transport";
import type { Room } from "./room.svelte";
import type { HeldWrite, OutgoingWrite } from "./room-types";

/** How long after a refused store to look again, in ms -- times how many refusals in a row. */
const AFTER_REFUSAL = 400;
/** Refusals in a row before leaving it to the next edit. */
const REFUSALS = 5;
/**
 * How long the document and its file go unchanged before one is compared with
 * the other, in ms, and up to as long again at random, since one member's
 * store is enough. Longer than a healthy store takes, shorter than what the
 * toolbar calls late (`saved.ts`).
 */
const QUIET_MS = 2_000;

/** The most `askAgainLater` waits, before its up to as much again. */
const LONGEST_ASK_MS = 15_000;
/** How long after a hand-over the host did not take to try again, in ms, twice as long each time, up to the second. */
const HAND_OVER_AGAIN_MS = [1_000, 30_000] as const;
/** Times one text is stored for want of a file that says it: two pages that disagree would otherwise go on for ever. */
const SAME_TEXT = 3;

/** What the server keeps as `\ufffd`, since no column holds it: U+0000, and half of a character (`backend/utils/storable.py`). */
const UNSTORABLE = /[\0\p{Surrogate}]/gu;

/** What `doc` holds, as a write says it: its Yjs state vector, in base64. */
const stateOf = (doc: Y.Doc): string => btoa(String.fromCharCode(...Y.encodeStateVector(doc)));

/** Whether `stored`, a file's text, is `text` as the server keeps it. */
export const isStoredAs = (text: string, stored: string): boolean =>
  stored === text || stored.replace(UNSTORABLE, "\ufffd") === text.replace(UNSTORABLE, "\ufffd");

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

  /** The last thing said here, if it was only kept as a draft and the file has yet to have it. */
  get heldDraft(): contract.Transaction | undefined {
    return this.#pendingDrafts.at(-1);
  }

  /** The last save made here, and whether it became the file, once that is known. See `Rooms.close`. */
  lastSave: { transaction: contract.Transaction; hasLanded: Promise<boolean> } | undefined;

  /** How many stores were asked for, and which of them was the last to become the file. */
  #turn = 0;
  #storedTurn = 0;
  /** The oldest store since then that did not: held as a draft, or refused. */
  #unstored: { turn: number; at: number } | undefined;

  #noteUnstored(turn: number, at: number) {
    if (turn > this.#storedTurn) this.#unstored ??= { turn, at };
  }

  #noteStored(turn: number) {
    this.#storedTurn = Math.max(this.#storedTurn, turn);
    if (this.#unstored !== undefined && this.#unstored.turn < turn) this.#unstored = undefined;
  }

  /**
   * Since when this room has held text that is not its file's; undefined when
   * the file says what the room does.
   *
   * The file is looked at because this room's own stores do not decide it:
   * whoever wrote it first may have written the same thing, another member's
   * store carries this one's work, and one made without this one's takes it
   * out again (`noteChange`).
   *
   * `own`: only for text this room was asked to store, and could not. What a
   * page that is going asks: for the moment a store takes to come by the room
   * it is this document that is short, and written then it would take the
   * newer text out of the file.
   */
  unstoredSince({ own = false }: { own?: boolean } = {}): number | undefined {
    const path = this.room.rooms.path(this.room.entry);
    const file = path === undefined ? undefined : this.room.rooms.workspace.readConfirmed(path);
    const isStored = file?.kind === "text" ? isStoredAs(this.room.text.toString(), file.text) : undefined;
    if (isStored) this.#unstored = undefined;
    if (own || this.#unstored !== undefined) return this.#unstored?.at;
    return isStored === false && !this.room.rooms.readonly ? this.#changedAt : undefined;
  }

  /** When the document or its file last changed. */
  #changedAt = Date.now();
  #quietTimer: ReturnType<typeof setTimeout> | undefined;
  #unanswered = 0;
  /** The last text stored because the file did not say it, and how often. */
  #storedAgain: { text: string; times: number } | undefined;

  /**
   * The document changed, or its file: once both have been still for a while,
   * the file is made to say what the room does.
   *
   * WHOEVER MADE AN EDIT STORES IT, and that alone leaves the file short. A
   * laptop that was offline sends what it had, and the file it writes is
   * without the lines typed elsewhere meanwhile. The room then gets both, on
   * every screen, and the file kept one until somebody typed again: that is
   * what was run, what the tutor read and what was handed in, under a toolbar
   * that said "Synced". Nobody made an edit, so nobody stored. So whoever has
   * the room open looks, and the first to look stores.
   */
  noteChange(): void {
    this.#changedAt = Date.now();
    this.checkOnceQuiet();
  }

  /** For a room on its way out. */
  stopChecking(): void {
    clearTimeout(this.#quietTimer);
  }

  /** `noteChange`, when nothing changed but the way to the others. */
  checkOnceQuiet(wait = QUIET_MS): void {
    clearTimeout(this.#quietTimer);
    if (this.room.isClosing) return;
    this.#quietTimer = setTimeout(
      () => void this.#storeWhatTheFileLacks().catch(() => undefined),
      wait * (1 + Math.random()),
    );
  }

  /**
   * The room is behind its file and the host did not answer, or lacks what
   * somebody's browser has still to bring: ask again, less often each time
   * nobody answers, since a host that comes back has a class asking.
   */
  askAgainLater(): void {
    this.#unanswered += 1;
    this.checkOnceQuiet(Math.min(QUIET_MS * 2 ** this.#unanswered, LONGEST_ASK_MS));
  }

  async #storeWhatTheFileLacks(): Promise<void> {
    const { room } = this;
    if (!room.ready) return;
    // With the service away too: a room that is behind writes nothing, and it
    // may be behind for no more than a request that failed.
    if (!room.isCaughtUp) {
      // Heard afresh, not only caught up with: the file may be bytes by now.
      const latest = room.rooms.token(room.entry);
      if (latest) room.hear(latest);
      return;
    }
    this.#unanswered = 0;
    // Whatever ends one of these is a change too, and asks again.
    if (!room.isLive || !room.speaks) return;
    // The answer may change the file, and announces nothing.
    if (room.rooms.workspace.unansweredSince(room.entry) !== undefined) return this.checkOnceQuiet();
    /**
     * NEVER OVER WORDS THIS DOCUMENT LACKS: first the host has put all the
     * file says into the room, and then what it put there has had time to
     * come here.
     */
    if (room.base !== room.rooms.token(room.entry)) {
      const base = room.base;
      await room.catchUp();
      if (room.base !== base) this.checkOnceQuiet();
      return;
    }
    const text = room.text.toString();
    const times = this.#storedAgain?.text === text ? this.#storedAgain.times : 0;
    if (times >= SAME_TEXT || !(await room.isUnstored())) return;
    // It may be the room that is short: somebody's save landed, and the
    // document it was made from is still in their browser.
    if (!(await room.rooms.host.isWhole(room.entry).catch(() => false))) return this.askAgainLater();
    if (await room.storeWhatNobodyStored()) this.#storedAgain = { text, times: times + 1 };
  }

  /** What `Room.send` does. */
  send(): OutgoingWrite {
    const turn = (this.#turn += 1);
    const askedAt = Date.now();
    const trouble = this.room.trouble;
    if (trouble !== undefined) {
      this.#noteUnstored(turn, askedAt);
      return this.#keepAsDraft(trouble.message);
    }

    /**
     * Marked as the room's own. The host moves the room's standing in the
     * same transaction that lands the write, so no settle, however soon after,
     * can carry this text back into a document that already has it -- which is
     * how a line came to be said twice.
     *
     * With what this document holds, so that a line deleted a moment later is
     * not taken for one the service lost, and put back (`Write.room_state`).
     */
    const { transaction, settled } = this.room.rooms.workspace.writeShared(
      this.room.entry,
      this.room.text.toString(),
      undefined,
      { inRoom: true, roomState: stateOf(this.room.doc) },
    );
    /**
     * The file has these words now, and the room may not get them for as long
     * as the service is away. The host is given them as this document has
     * them, so that whoever opens the file next finds the same words there,
     * and not a second set beside the ones this browser brings back.
     */
    this.lastSave = {
      transaction,
      // Not answered is not landed: it is sent again, and may be refused by then.
      hasLanded: settled.then(({ rejected }) => !rejected, () => false),
    };
    const isAhead = this.room.isHandingOver;
    if (isAhead) void this.#carryThroughHost();
    const handOver = this.#handOver;

    /**
     * Taken back here rather than by whoever awaits, so that a caller which
     * never awaits at all still leaves the bookkeeping straight. A refusal
     * never became content, so nothing about the room's base changed.
     */
    void settled.then(
      (answer) => {
        if (answer.rejected) {
          this.#noteUnstored(turn, askedAt);
          return void this.#retryAfterRefusal();
        }
        this.#noteStored(turn);
        this.#refusals = 0;
        this.room.base = transaction;
        // The store was tried until it landed, and what goes with it may not have.
        if (isAhead && this.#taken < handOver && !this.#serviceHasAll) void this.#carryThroughHost();
        // No `markStored` note: the host moved the room's standing in the
        // request that landed the write, whether `/transactions` or a
        // reconnect's Initialize did (`wsfs/main.py` `_room_write`).
      },
      // Not answered, or not yet: it may be refused later, with nobody waiting
      // to hear it, or its bytes were lost on this machine. The room still
      // holds the text, so it is stored again.
      () => {
        this.#noteUnstored(turn, askedAt);
        void this.#retryAfterRefusal();
      },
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

  /** How many hand-overs were begun, and the latest of them that the host took. */
  #handOver = 0;
  #taken = 0;

  get #serviceHasAll(): boolean {
    return this.room.isLive && !this.room.isHandingOver;
  }

  /**
   * Ask the host to put what this document holds into the room.
   *
   * Losing the collaboration server should not mean losing collaboration --
   * only losing the direct route to it. Sent as an update rather than as
   * text, so it merges exactly once however many ways it arrives, including
   * this client's own connection when that comes back.
   *
   * UNTIL THE HOST TAKES IT, or the service has it. The two are usually lost
   * at once, being behind the same network. The store goes when the host is
   * back, since the outbox keeps trying, and what the host has then is the
   * text and not whose characters they are: some seconds later it fills the
   * room from the text, and this browser's own stand beside that. So also for
   * a file closed meanwhile, whose store is still to land. A later hand-over
   * holds all that this one does, and takes its place.
   */
  async #carryThroughHost(): Promise<void> {
    const mine = (this.#handOver += 1);
    const { room } = this;
    const [first, longest] = HAND_OVER_AGAIN_MS;
    let wait: number = first;
    while (room.replacement === undefined) {
      try {
        await room.rooms.host.handOver(room.entry, Y.encodeStateAsUpdate(room.doc));
        this.#taken = Math.max(this.#taken, mine);
        return;
      } catch (reason) {
        // Nothing is lost meanwhile: it is in the document, and on this computer's disk.
        if (reason instanceof Refusal && reason.isFinal) return;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, longest);
      if (mine !== this.#handOver || this.#serviceHasAll) return;
    }
  }

  /**
   * The connection dropped. A service that restarts may have lost the last
   * changes it confirmed, while the file has them: the host puts them back
   * from its own copy, and that is seconds behind. So it is given this
   * document, one place that has them as they were made. Put back from the
   * file's text they are other characters, and stand beside these once this
   * tab is back in the room. (`Keeper.hand_over`, `backend/wsfs/keeper.py`.)
   *
   * WHOEVER MADE THEM: a program's write is in no tab as its own. Only a room
   * as the host first filled it, one author and nothing deleted, is not worth
   * sending: the host can make that again.
   */
  handOverWhatMayBeLost(): void {
    const { doc } = this.room;
    const authors = Y.decodeStateVector(Y.encodeStateVector(doc)).size;
    if (authors > 1 || Y.snapshot(doc).ds.clients.size > 0) void this.#carryThroughHost();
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

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { handsOver, storesAfterRefusals, unstoredThrough } from "./room-store.harness";

declare namespace isStoredAs {
  /** A character no column holds is kept as the replacement character: the file still says what the room does. */
  export type Cases = Table<
    typeof isStoredAs,
    [
      [args: [text: "a", stored: "a"], expected: true],
      [args: [text: "a", stored: "b"], expected: false],
      [args: [text: "a\0", stored: "a\uFFFD"], expected: true],
      [args: [text: "a\uD83D", stored: "a\uFFFD"], expected: true],
      [args: [text: "a\uD83D\uDE00", stored: "a\uFFFD"], expected: false],
    ]
  >;
}

declare namespace RoomStore {
  /**
   * Text is unstored until a store makes it the file, or somebody else's says
   * the same; held or refused, it still is. A store answered late says
   * nothing about the one held after it.
   */
  export type Unstored = [
    Expect<Invoke<typeof unstoredThrough, [["accepted"]]>, "=", [false]>,
    Expect<Invoke<typeof unstoredThrough, [["held", "accepted"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unstoredThrough, [["refused", "accepted"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unstoredThrough, [["refused", "written by somebody else"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unstoredThrough, [["sent", "held", "answered"]]>, "=", [true, true, true]>,
  ];

  /**
   * A store turned away is made again, though nobody types: whoever's landed
   * first need not have had this edit. Five times in a row at most, a little
   * later each time.
   */
  export type AgainAfterRefusals = Table<
    typeof storesAfterRefusals,
    [
      [args: [refusals: 0], expected: [0]],
      [args: [refusals: 1], expected: [0, 400]],
      [args: [refusals: 9], expected: [0, 400, 1200, 2400, 4000, 6000]],
    ]
  >;

  /**
   * What a store holds that the service has not got follows it to the host,
   * however the first try went. Seconds after a store lands without it the
   * host fills the room from the file's text, and what this browser brings
   * back later stands beside that: the lines typed while both were away were
   * there twice. A file closed meanwhile is no different: its store still
   * lands. Once the service has it, or the host will never take it, nobody
   * asks any more.
   */
  export type HandsOver = Table<
    typeof handsOver,
    [
      [args: [{ hostBackAt: 0 }], expected: { asked: 1; takenWithin: [0] }],
      [args: [{ hostBackAt: 10_000 }], expected: { asked: 5; takenWithin: [0] }],
      [args: [{ hostBackAt: 2_000; isFirstNeverAnswered: true }], expected: { asked: 2; takenWithin: [0] }],
      [args: [{ hostBackAt: 10_000; then: "the service has it" }], expected: { asked: 2; takenWithin: [] }],
      [args: [{ hostBackAt: 10_000; then: "the file is closed" }], expected: { asked: 5; takenWithin: [0] }],
      [args: [{ hostBackAt: 10_000; then: "the host refuses it" }], expected: { asked: 4; takenWithin: [] }],
    ]
  >;
}
