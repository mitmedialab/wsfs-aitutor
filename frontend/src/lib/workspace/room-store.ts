/**
 * What is typed in a room, saved to its file: what `Room.send` does, and
 * whoever has the room open seeing to it that the file says what the room does.
 *
 * A save carries what the document took in since the last one, by anybody
 * (`Workspace.save`). The server puts it in its own copy of the document, and
 * the file says what that does, so a save is never out of date and never takes
 * out what this document has not heard of. All there is to get right here is
 * that nothing the document took in is left out of every save.
 *
 * WHAT IS UNSAVED is what the document has beyond what the backend is known to
 * have of it, and nothing else decides it: not the file's text, which comes
 * later, and not what became of a save.
 *
 * One per room, made by the room (`room.svelte.ts`).
 */
import * as Y from "yjs";

import type { contract, Submission } from "../wsfs";
import { fromBase64 } from "../wsfs/bytes";
import { INCOMPLETE, isUnread } from "../wsfs/contract";
import { NotStored } from "../wsfs/transport";
import type { Room } from "./room.svelte";
import { CONTENT } from "./room-text";

/**
 * How long the document goes unchanged, here and at the backend, before what is
 * unsaved is saved, in ms, and up to as long again at random, since one member's
 * save is enough. Longer than a healthy save takes, shorter than what the
 * toolbar calls late (`saved.ts`).
 */
const QUIET_MS = 2_000;
/** The most `#askAgainLater` waits, before its up to as much again. */
const LONGEST_ASK_MS = 15_000;
/** How long a save may wait for its answer: a day away from a network. */
const ANSWERED_WITHIN_MS = 24 * 60 * 60 * 1000;
/** How many updates are held one by one. `Y.mergeUpdates` takes the square of how many it is given: ten people typing for an hour held a page up for half a minute. */
const PACK = 200;

const NOTHING = new Uint8Array([0, 0]);
const asOne = (updates: Uint8Array[]): Uint8Array =>
  updates.length > 1 ? Y.mergeUpdates(updates) : (updates[0] ?? NOTHING);

/** One room's saving. See `Room.send`. */
export class RoomStore {
  constructor(readonly room: Room) {}

  /** What the backend is known to have of the document: what it answered when asked for it, and what each write it told of since has changed. */
  #stored = new Y.Doc();
  /** What the document took in from anybody else, but for what the backend turned out to have (`#letGo`) and what a save is on its way with. */
  #unsaved: Uint8Array[] = [];
  /** How many of those, the newest, are held one by one. */
  #loose = 0;
  /** What the saves with no answer yet carried. */
  readonly #unanswered = new Map<contract.Transaction, Uint8Array>();
  /** What the last save said, until the server is known to have taken it. If it doesn't, that text is kept (`Mutations.keepTextOf`). */
  #untaken: string | undefined;
  /** The text the server last refused: it is not asked to take that twice. */
  #offered: string | undefined;
  /** Since when the server has refused what is here. */
  #refusedAt: number | undefined;

  /** When the document last took in what the backend may lack. Undefined while that is nothing, or only what this machine's copy had, which has it still. */
  #changedAt: number | undefined;
  #quietTimer: ReturnType<typeof setTimeout> | undefined;
  #asks = 0;

  /** What to ask the backend from, as a Yjs state vector. */
  get state(): Uint8Array {
    return Y.encodeStateVector(this.#stored);
  }

  /** What the file said when the backend last told of it. */
  get storedText(): string {
    return this.#stored.getText(CONTENT).toString();
  }

  /** The backend has `update`, in answer to `state` or as somebody's write. */
  hear(update: Uint8Array): void {
    Y.applyUpdate(this.#stored, update);
    this.#lookOnceQuiet();
  }

  /**
   * All that the backend has was heard, and this document has it too: what this
   * has beyond it is unsaved. That is what a page that died had not saved, what
   * reached the room and no file, and what a refused save had carried.
   */
  begin(): void {
    this.#unsaved = [Y.encodeStateAsUpdate(this.room.doc, this.state)];
    this.#changedAt ??= Date.now();
    this.#letGo();
  }

  /**
   * Whether `answer` lacks something the backend was known to have: it went back
   * to a backup, or a write was heard of while it answered. Then nothing is known
   * any more, and it has to be asked for everything.
   */
  forgetsAfter({ state, update }: contract.OpenedDocument): boolean {
    const has = Y.createSnapshot(Y.mergeDeleteSets([Y.decodeUpdate(fromBase64(update)).ds]), Y.decodeStateVector(fromBase64(state)));
    if (Y.snapshotContainsUpdate(has, Y.encodeStateAsUpdate(this.#stored, fromBase64(state)))) return false;
    this.#stored = new Y.Doc();
    return true;
  }

  /** The document took `update` in, from anybody but the backend. */
  noteUpdate(update: Uint8Array): void {
    this.#unsaved.push(update);
    this.#loose += 1;
    if (this.#loose === PACK) this.#pack();
    this.#changedAt = Date.now();
    this.#lookOnceQuiet();
  }

  /** This machine's copy was read into the document. Whether the backend lacks any of that, its answer says. */
  noteCopy(): void {
    this.#changedAt = undefined;
  }

  #pack(): void {
    if (this.#loose > 1) this.#unsaved.push(asOne(this.#unsaved.splice(-this.#loose)));
    this.#loose = 0;
  }

  /** Let go of what the backend has by now, whoever saved it. */
  #letGo(): void {
    if (this.#unsaved.length === 0) return;
    this.#pack();
    const stored = Y.snapshot(this.#stored);
    this.#unsaved = this.#unsaved.filter((update) => !Y.snapshotContainsUpdate(stored, update));
    if (this.#unsaved.length > 0) return;
    this.#asks = 0;
    this.#untaken = this.#offered = this.#refusedAt = this.#changedAt = undefined;
  }

  /** For a room on its way out. */
  stopLooking(): void {
    clearTimeout(this.#quietTimer);
  }

  /**
   * The document changed, or the backend's: once both have been still for a
   * while, what is unsaved is saved.
   *
   * WHOEVER MADE AN EDIT SAVES IT, and that alone can leave the file short: a
   * page may die with its typing in the room and in no save. So whoever has
   * the room open looks, and the first to look saves.
   */
  #lookOnceQuiet(wait = QUIET_MS): void {
    clearTimeout(this.#quietTimer);
    if (this.room.isClosing) return;
    this.#quietTimer = setTimeout(() => this.look(), wait * (1 + Math.random()));
  }

  /** Ask again, less often each time: a host that comes back has a class asking. */
  #askAgainLater(): void {
    this.#asks += 1;
    this.#lookOnceQuiet(Math.min(QUIET_MS * 2 ** this.#asks, LONGEST_ASK_MS));
  }

  /**
   * Save what is unsaved now, whoever typed it, unless there is still something
   * to wait for. Where that can't be saved, by somebody who may only read or
   * since the server refuses it, the backend is asked: nobody may have said
   * that the file has another document.
   */
  look(): void {
    const { room } = this;
    if (!room.ready || room.replacement !== undefined || room.isClosing) return;
    if (room.rooms.workspace.unansweredSince(room.entry) !== undefined || !room.isCaughtUp) return this.#lookOnceQuiet();
    this.#letGo();
    if (this.#unsaved.length === 0) return;
    if (this.#toSend().length > 0) return void this.send();
    void room.catchUp();
    this.#askAgainLater();
  }

  /** What is unsaved, but for what the server has refused already. */
  #toSend(): Uint8Array[] {
    return this.unsavedSince() === undefined || this.#offered === this.room.text.toString() ? [] : this.#unsaved;
  }

  /** Since when this room has held what the backend isn't known to have, and no save is on its way with, or the server refused. */
  unsavedSince(): number | undefined {
    if (this.room.rooms.readonly || this.room.replacement !== undefined) return undefined;
    this.#letGo();
    return this.#refusedAt ?? (this.#unsaved.length > 0 ? this.#changedAt : undefined);
  }

  /** What `Room.send` does. */
  send(): Submission {
    const { room } = this;
    if (room.replacement !== undefined) return this.#keepAsDraft();
    const askedAt = Date.now();
    const text = room.text.toString();
    const update = asOne(this.#unsaved);
    this.#unsaved = [];
    this.#loose = 0;
    const { transaction, settled } = room.rooms.workspace.save(room.entry, room.document!, update, text);
    this.#unanswered.set(transaction, update);
    this.#untaken = text;
    /** Taken note of here rather than by whoever awaits, who may not. */
    void settled.then(
      (answer) => {
        this.#unanswered.delete(transaction);
        if (!answer.rejected) {
          this.#refusedAt = undefined;
          if (this.#untaken === text) this.#untaken = undefined;
          return;
        }
        this.#putBack(update, askedAt);
        if (answer.reason !== INCOMPLETE) {
          this.#refusedAt ??= askedAt;
          this.#offered = text;
        }
        if (isUnread(answer.reason)) void room.catchUp();
        this.#lookOnceQuiet();
      },
      async (reason) => {
        // Sent again by itself until it is answered, with nobody told what the answer was.
        if (!(reason instanceof NotStored)) await room.rooms.workspace.answered(transaction, ANSWERED_WITHIN_MS);
        this.#unanswered.delete(transaction);
        this.#putBack(update, askedAt);
        this.#askAgainLater();
      },
    );
    return { transaction, settled };
  }

  /** A save made at `askedAt` was not taken, or nobody knows. */
  #putBack(update: Uint8Array, askedAt: number): void {
    this.#unsaved.unshift(update);
    this.#changedAt ??= askedAt;
  }

  /** The room is being put down, or the page is going: nobody here will look again. */
  sendWhatIsLeft(): void {
    if (this.room.replacement === undefined && this.#toSend().length > 0) this.send();
  }

  /**
   * The page is going, with typing the server has not answered for: all of it
   * is sent once more in a request that outlives the page, and noted on this
   * machine for the next visit (`Workspace.rescue`).
   */
  rescue(): void {
    const { document, replacement } = this.room;
    if (document === undefined || replacement !== undefined) return;
    const unsaved = this.#toSend();
    if (this.#unanswered.size + unsaved.length === 0) return;
    const [only] = this.#unanswered.keys();
    this.room.rooms.workspace.rescue(
      this.room.entry,
      document,
      asOne([...this.#unanswered.values(), ...unsaved]),
      this.#unanswered.size === 1 && unsaved.length === 0 ? only : undefined,
    );
  }

  /** The file is not this room's text any more, so what is typed can go nowhere but its history. */
  #keepAsDraft(): Submission {
    return this.room.rooms.workspace.keep(this.room.entry, this.room.text.toString());
  }

  /**
   * The file has another document now, and says `file`. What this one says is
   * kept in its author's history if it is something else: here nobody knows which
   * of it the file ever had. Not twice, if a save that wasn't taken said it.
   */
  keepUnless(file: string): void {
    const text = this.room.text.toString();
    if (this.room.rooms.readonly || text === file) return;
    if (this.#untaken !== text) void this.#keepAsDraft().settled.catch(() => undefined);
    this.room.rooms.wentToHistory(this.room.entry);
  }

  /** The file is no text any more: what this room was showing is kept in its author's history, if it was showing any. */
  keepWhatWasShowing(): void {
    if (!this.room.rooms.readonly && this.room.ready && this.room.text.length > 0) void this.#keepAsDraft().settled.catch(() => undefined);
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { unsavedThrough } from "./room.harness";

declare namespace RoomStore {
  /** What is typed is unsaved until the backend has it, whoever's save that was; refused, it still is. */
  export type Unsaved = [
    Expect<Invoke<typeof unsavedThrough, [["type", "save"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "wait"]]>, "=", [true, true, true]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "a classmate saves it"]]>, "=", [true, false]>,
  ];
}
