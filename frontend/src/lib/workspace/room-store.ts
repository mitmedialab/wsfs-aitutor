/**
 * What is typed in a room, saved to its file: what `Room.send` does, and
 * whoever has the room open seeing to it that the file says what the room does.
 *
 * A save carries what the document has that no save had, whoever typed it
 * (`Workspace.save`). The server puts it in its own copy of the document, and
 * the file says what that does, so a save is never out of date and never takes
 * out what this document has not heard of. All there is to get right here is
 * that nothing the document has is left out of every save.
 *
 * WHAT IS UNSAVED is what the document has beyond what the backend is known to
 * have of it, and nothing else decides it: not the file's text, which comes
 * later, and not what became of a save. It is worked out each time it is asked
 * for, which takes a millisecond in a megabyte of text.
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
/** The most that is left between two questions to the backend about an open file. `#askAgainLater` waits up to as much again at random. */
export const LONGEST_ASK_MS = 15_000;
const NOTHING = new Uint8Array([0, 0]);

/** What two who have the same document have of it together. */
const together = (one: Y.Snapshot, other: Y.Snapshot): Y.Snapshot => {
  const state = new Map(one.sv);
  for (const [client, clock] of other.sv) state.set(client, Math.max(clock, state.get(client) ?? 0));
  return Y.createSnapshot(Y.mergeDeleteSets([one.ds, other.ds]), state);
};

/** One room's saving. See `Room.send`. */
export class RoomStore {
  constructor(readonly room: Room) {}

  /** What the backend is known to have of the document: what it answered when asked for it, and what each write it told of since has changed. */
  #stored = new Y.Doc();
  /** What this document had as it was last saved, until the backend has told of that, or what became of it is not known. */
  #sent: { had: Y.Snapshot; transaction: contract.Transaction } | undefined;
  /**
   * What the last save said, until the server is known to have taken it: if it
   * doesn't, that text is kept (`Mutations.keepTextOf`). `refusedAt`: since when
   * it has refused what is here. It isn't asked to take the same text twice.
   */
  #untaken: { text: string; refusedAt?: number } | undefined;

  /** When the document last took in what the backend may lack. Undefined while that is nothing, or only what this machine's copy had, which has it still. */
  #changedAt: number | undefined;
  #quietTimer: ReturnType<typeof setTimeout> | undefined;
  /** How often `look` has found what is unsaved now, and could not see it saved. */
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
    // An answer to `look` is no reason to look again any sooner.
    if (this.#asks === 0) this.#lookOnceQuiet();
  }

  /**
   * All that the backend has was heard, and this document has it too. What this
   * has beyond it is unsaved: what a page that died had not saved, what reached
   * the room and no file, and what a save had carried of which nobody heard again.
   */
  begin(): void {
    this.#sent = undefined;
    this.#changedAt ??= Date.now();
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

  /** The document took something in, from anybody but the backend. */
  noteChange(): void {
    this.#changedAt = Date.now();
    this.#asks = 0;
    this.#lookOnceQuiet();
  }

  /** This machine's copy was read into the document. Whether the backend lacks any of that, its answer says. */
  noteCopy(): void {
    this.#changedAt = undefined;
  }

  /**
   * What the document has beyond the backend's, or beyond that and `sent`, if it
   * has anything. As Yjs writes one, an update has every deletion there ever was
   * in the document: 3 KB after somebody's hour of typing, 21 KB after ten
   * people's in one long text. The backend stores only those it hasn't got.
   */
  #beyond(sent?: Y.Snapshot): Uint8Array | undefined {
    const stored = Y.snapshot(this.#stored);
    const known = sent === undefined ? stored : together(stored, sent);
    const update = Y.encodeStateAsUpdate(this.room.doc, Y.encodeStateVector(known.sv));
    return Y.snapshotContainsUpdate(known, update) ? undefined : update;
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
   * to wait for. Where no save is to be made of it the backend is asked what it
   * has: of a save it hasn't told of, of what it refuses, and by somebody who may
   * only read. Nobody may have said that the file has another document.
   */
  look(): void {
    const { room } = this;
    if (!room.ready || room.replacement !== undefined || room.isClosing) return;
    if (room.rooms.workspace.unansweredSince(room.entry) !== undefined || !room.isCaughtUp) return this.#lookOnceQuiet();
    if (this.#beyond() === undefined) {
      this.#sent = this.#untaken = this.#changedAt = undefined;
      this.#asks = 0;
      return;
    }
    if (this.#isToBeSent()) this.send();
    else void room.catchUp();
    this.#askAgainLater();
  }

  /** Whether anything is unsaved but what the server has refused already. */
  #isToBeSent(): boolean {
    return this.unsavedSince() !== undefined && !this.#isRefused();
  }

  #isRefused(): boolean {
    return this.#untaken?.refusedAt !== undefined && this.#untaken.text === this.room.text.toString();
  }

  /** Since when this room has held what the backend isn't known to have, and no save is on its way with, or the server refused. */
  unsavedSince(): number | undefined {
    return this.room.rooms.readonly ? undefined : this.#beyondSince();
  }

  /** The same, for somebody who may only read, and so can't have it saved. */
  notInFileSince(): number | undefined {
    return this.room.rooms.readonly ? this.#beyondSince() : undefined;
  }

  #beyondSince(): number | undefined {
    if (this.room.replacement !== undefined || this.#changedAt === undefined) return undefined;
    return this.#beyond(this.#sent?.had) === undefined ? undefined : (this.#untaken?.refusedAt ?? this.#changedAt);
  }

  /** What `Room.send` does. */
  send(): Submission {
    const { room } = this;
    if (room.replacement !== undefined) return this.#keepAsDraft();
    const askedAt = Date.now();
    const text = room.text.toString();
    const submission = room.rooms.workspace.save(room.entry, room.document!, this.#beyond(this.#sent?.had) ?? NOTHING, text);
    this.#sent = { had: Y.snapshot(room.doc), transaction: submission.transaction };
    const untaken = (this.#untaken = { text, refusedAt: this.#untaken?.refusedAt });
    /** Taken note of here rather than by whoever awaits, who may not. */
    void submission.settled.then(
      (answer) => {
        if (!answer.rejected) {
          if (this.#untaken === untaken) this.#untaken = undefined;
          return;
        }
        // Nor will a later save be taken that builds on it.
        this.#sent = undefined;
        untaken.refusedAt = answer.reason === INCOMPLETE ? undefined : (untaken.refusedAt ?? askedAt);
        if (isUnread(answer.reason)) void room.catchUp();
        this.#lookOnceQuiet();
      },
      (reason) => {
        // Otherwise it is sent again by itself until it is answered, with nobody told what the answer was.
        if (reason instanceof NotStored) this.#sent = this.#untaken = undefined;
        this.#askAgainLater();
      },
    );
    return submission;
  }

  /** The room is being put down, or the page is going: nobody here will look again. */
  sendWhatIsLeft(): void {
    if (this.room.replacement === undefined && this.#isToBeSent()) this.send();
  }

  /**
   * The page is going, with typing the server has not answered for: all of it
   * is sent once more in a request that outlives the page, and noted on this
   * machine for the next visit (`Workspace.rescue`). As the last save, if nothing
   * was typed since: the server takes that once, however often it arrives.
   */
  rescue(): void {
    const { document, replacement, rooms, entry } = this.room;
    if (document === undefined || replacement !== undefined || rooms.readonly || this.#changedAt === undefined || this.#isRefused()) return;
    const update = this.#beyond();
    if (update === undefined) return;
    const isAllSent = this.#sent !== undefined && this.#beyond(this.#sent.had) === undefined;
    rooms.workspace.rescue(entry, document, update, isAllSent ? this.#sent?.transaction : undefined);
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
    if (this.#untaken?.text !== text) void this.#keepAsDraft().settled.catch(() => undefined);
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
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { askWithNoEnd, typeBesideSomethingElse, unsavedThrough } from "./room.harness";

declare namespace RoomStore {
  /** What is typed is unsaved until the backend has it, whoever's save that was; refused, it still is. */
  export type Unsaved = [
    Expect<Invoke<typeof unsavedThrough, [["type", "save"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "wait"]]>, "=", [true, true, true]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "a classmate saves it"]]>, "=", [true, false]>,
  ];

  /**
   * What never gets into the file is asked about for as long as the page is
   * open, by everybody who has it open, so less and less often: some twice a
   * minute.
   */
  export type AskedWithNoEnd = Table<
    typeof askWithNoEnd,
    [
      [args: [{}], expected: { isOften: false }],
      [args: [{ readonly: true }], expected: { isOften: false }],
    ]
  >;

  /**
   * Anybody can put into a room what is no text, and it is in everybody's
   * document from then on. Nobody's typing is held up by it, and it is gone with
   * the first save. If a save can't be read all the same, its text is kept in
   * its author's history, and the page says that it is unsaved.
   */
  export type SomethingElseInTheRoom = Table<
    typeof typeBesideSomethingElse,
    [
      [args: [{}], expected: { file: "a\nmine\ntheirs\n"; isAllText: true; unsaved: [false, false]; kept: undefined }],
      [args: [{ isRefused: true }], expected: { file: "a\n"; isAllText: false; unsaved: [true, true]; kept: "a\nmine\ntheirs\n" }],
    ]
  >;
}
