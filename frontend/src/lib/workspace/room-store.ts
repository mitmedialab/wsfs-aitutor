/**
 * What somebody typing in a room has on screen, saved: what `Room.send` does.
 *
 * A SAVE IS WHAT THIS PERSON SAW, to the letter (`Typed.text`), and the server
 * keeps it as that. Snapshots name saves, so nothing here may change the text,
 * wait for anybody else's, or leave a save out.
 *
 * WHAT THE FILE SAYS is another matter: what its document says, which Hocuspocus
 * merges and gives to the server. A save also says it at once, if it was typed on
 * the version the file is at (`#since`), so nobody waits for Hocuspocus to
 * read what was just typed.
 *
 * AND EACH SAVE CARRIES THE CHARACTERS that the server isn't known to have
 * (`#beyond`), whoever typed them. The server keeps those for Hocuspocus. So it
 * makes no difference to anybody's typing which of the two can be reached: it is
 * in the document once, by the one way or the other or both.
 *
 * One per room, made by the room (`room.svelte.ts`).
 */
import * as Y from "yjs";

import type { contract, Submission } from "../wsfs";
import { NotStored } from "../wsfs/transport";
import type { Typed } from "../wsfs/types";
import type { Room } from "./room.svelte";

/** How long after a change to look whether what this document has is anywhere else, in ms, and up to as long again at random. */
const QUIET_MS = 2_000;
/** The most that is left between two such looks, or two questions to the backend about an open file. */
export const LONGEST_ASK_MS = 15_000;
const NOTHING = new Uint8Array([0, 0]);

/** What two who have the same document have of it together. */
const together = (one: Y.Snapshot, other: Y.Snapshot): Y.Snapshot => {
  const state = new Map(one.sv);
  for (const [client, clock] of other.sv) state.set(client, Math.max(clock, state.get(client) ?? 0));
  return Y.createSnapshot(Y.mergeDeleteSets([one.ds, other.ds]), state);
};

type Sent = { typed: Typed; had: Y.Snapshot; transaction: contract.Transaction };

/** One room's saving. See `Room.send`. */
export class RoomStore {
  constructor(readonly room: Room) {}

  /** What the server is known to have of the document. */
  #stored = Y.emptySnapshot;
  /** The last save, until it is answered. */
  #sent: Sent | undefined;
  /** What the last save said that the server has, wherever it has it. */
  #said: string | undefined;
  /** Since when the server has refused to have what is on screen, and what that was. */
  #refused: { text: string; since: number } | undefined;

  /** The newest version of the file that is known to be in this document: what a save says that it was typed on. */
  #since: contract.Version | undefined;
  readonly #own = new Set<contract.Transaction>();
  /**
   * What the last save said that it was typed on, if that save was kept beside the
   * file and Hocuspocus isn't there to see to it. Saved on the same version once
   * more, it would only be kept beside once more.
   */
  #besideOn: contract.Version | undefined;

  /** When the document last took in what neither the server nor this machine's copy may have. */
  #changedAt: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #looks = 0;

  /** The server has `update`, and the file is at `version` with it. */
  hasStored(update: Uint8Array, version: contract.Version): void {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    this.#stored = Y.snapshot(doc);
    this.#since = version;
    this.#lookSoon(this.#isBehind ? this.#nextWait() : undefined);
  }

  /** The version the file is at, as far as anybody here heard. */
  get #head(): contract.Version | null {
    return this.room.rooms.token(this.room.entry);
  }

  /**
   * The server has a version that is not in what it hands over of the document: one
   * that was written whole over the file, which only Hocuspocus can put in. It has to
   * be asked again, for nobody says when that has been done.
   */
  get #isBehind(): boolean {
    const head = this.#head;
    return !this.room.isLive && head !== null && head !== this.#since && !this.#own.has(head);
  }

  /**
   * The file is at `version` now. Answers whether this document may lack what
   * that says, and has to be asked for: whatever Hocuspocus tells this page, it
   * tells it about as soon as the server does.
   */
  hear(version: contract.Version): boolean {
    if (this.#own.has(version) || version === this.#since) return false;
    if (!this.room.isLive) return true;
    this.#since = version;
    return false;
  }

  /** The document took something in, from anybody but the server. */
  noteChange(): void {
    this.#changedAt = Date.now();
    this.#looks = 0;
    this.#lookSoon();
  }

  /** This machine's copy was read into the document. It has that still, so nobody need be told that it isn't saved. */
  noteCopy(): void {
    this.#changedAt = undefined;
  }

  /** What the document has beyond `known`, if it has anything. */
  #beyond(known = this.#stored): Uint8Array | undefined {
    const update = Y.encodeStateAsUpdate(this.room.doc, Y.encodeStateVector(known.sv));
    return Y.snapshotContainsUpdate(known, update) ? undefined : update;
  }

  /** For a room on its way out. */
  stopLooking(): void {
    clearTimeout(this.#timer);
  }

  #lookSoon(wait = QUIET_MS): void {
    clearTimeout(this.#timer);
    if (this.room.isClosing) return;
    this.#timer = setTimeout(() => this.look(), wait * (1 + Math.random()));
  }

  /** Longer each time, until something changes. */
  #nextWait(): number {
    return Math.min(QUIET_MS * 2 ** this.#looks, LONGEST_ASK_MS);
  }

  /**
   * WHILE HOCUSPOCUS IS AWAY, see to it that the server has all that this
   * document has, and that the file says so: what a page that died had typed and
   * not saved, and what two people typed at once. And that this document has what
   * the file says. Otherwise that is Hocuspocus's to do, and there is nothing to
   * look for.
   */
  look(): void {
    const { room } = this;
    if (!room.ready || room.replacement !== undefined || room.isClosing) return;
    if (room.hasAll) {
      this.#besideOn = undefined;
      return;
    }
    const isBehind = this.#isBehind && room.isCaughtUp;
    const isUnsaved = !room.rooms.readonly && this.#saveWhatIsLeft();
    if (isBehind) void room.catchUp();
    if (!isUnsaved && !isBehind) return;
    this.#looks += 1;
    this.#lookSoon(this.#nextWait());
  }

  /** Save what the server lacks, or the file, unless a save is on its way. Answers whether there is any such thing, or may be. */
  #saveWhatIsLeft(): boolean {
    const { room } = this;
    // One that failed is sent again by itself (`writes.ts`).
    const isOnItsWay = room.rooms.workspace.unansweredSince(room.entry) !== undefined;
    // Answered, then, though its first try failed and nobody here was told: the server has its text.
    if (!isOnItsWay && this.#sent !== undefined) {
      this.#said = this.#sent.typed.text;
      this.#sent = undefined;
    }
    if (isOnItsWay || !room.isCaughtUp) return true;
    const isNotInFile = this.#besideOn !== undefined && this.#besideOn !== this.#since;
    if (!isNotInFile && this.#beyond() === undefined) return false;
    if (this.#refused?.text !== room.text.toString()) this.send();
    return true;
  }

  /** Since when there has been something here that nobody else is known to have, and no save is on its way with. */
  unsavedSince(): number | undefined {
    return this.room.rooms.readonly ? undefined : this.#beyondSince();
  }

  /** The same, for somebody who may only read, and so can't have it saved. */
  notInFileSince(): number | undefined {
    return this.room.rooms.readonly ? this.#beyondSince() : undefined;
  }

  #beyondSince(): number | undefined {
    if (this.room.replacement !== undefined || this.#changedAt === undefined) return undefined;
    if (this.#refused?.text === this.room.text.toString()) return this.#refused.since;
    if (this.room.hasAll) return undefined;
    return this.#beyond(this.#sent && together(this.#stored, this.#sent.had)) && this.#changedAt;
  }

  #typed(origin: contract.StatedOrigin): Typed {
    const { room } = this;
    return {
      text: room.text.toString(),
      document: room.document!,
      since: this.#since ?? room.document!,
      update: this.#beyond() ?? NOTHING,
      origin,
    };
  }

  /** What `Room.send` does. */
  send(origin: contract.StatedOrigin = "typing"): Submission {
    const { room } = this;
    if (room.replacement !== undefined) return this.#keepAsDraft(origin);
    const askedAt = Date.now();
    const typed = this.#typed(origin);
    const submission = room.rooms.workspace.save(room.entry, typed);
    const { transaction } = submission;
    const sent = (this.#sent = { typed, had: Y.snapshot(room.doc), transaction });
    this.#own.add(transaction);
    // What is typed next is typed on this.
    this.#since = transaction;
    /** Taken note of here rather than by whoever awaits, who may not. */
    void submission.settled.then(
      (answer) => {
        if (this.#sent === sent) this.#sent = undefined;
        this.#said = typed.text;
        if (answer.rejected) {
          this.#refused = { text: typed.text, since: this.#refused?.since ?? askedAt };
          void room.catchUp();
          return;
        }
        this.#refused = undefined;
        this.#besideOn = answer.draft ? typed.since : undefined;
        if (!answer.draft || room.isLive) this.#stored = together(this.#stored, sent.had);
        if (!answer.draft) return;
        // Typed on something older than the file: Hocuspocus says what both make, or the next save does, on what the file says now.
        if (room.isLive) this.#since = this.#head ?? this.#since;
        else {
          /**
           * The file isn't at what this page took it to be at, and nobody is here
           * to say why. If the server went back to a backup, it lacks what this
           * page counts as stored. So nothing counts as stored until it has said
           * what it has: the page says that it is unsaved, and one that goes
           * meanwhile leaves all of its document behind.
           */
          this.#stored = Y.emptySnapshot;
          void room.catchUp();
        }
        this.#lookSoon();
      },
      (reason) => {
        if (reason instanceof NotStored && this.#sent === sent) this.#sent = undefined;
        this.#lookSoon();
      },
    );
    return submission;
  }

  /** The room is being put down: nobody here will look again. */
  sendWhatIsLeft(): void {
    if (this.room.replacement === undefined && this.#sent === undefined && this.unsavedSince() !== undefined) this.send("leaving");
  }

  /**
   * The page is going, with something on screen that the server has not answered
   * for: it is sent once more in a request that outlives the page, and noted on
   * this machine for the next visit (`Workspace.rescue`). As the last save, if
   * nothing was typed since: the server takes that once, however often it arrives,
   * and it says what it was made for then.
   */
  rescue(): void {
    const { document, replacement, rooms, entry } = this.room;
    if (document === undefined || replacement !== undefined || rooms.readonly || this.#changedAt === undefined) return;
    if (this.#sent !== undefined && this.#sent.typed.text === this.room.text.toString())
      return rooms.workspace.rescue(entry, this.#sent.typed, this.#sent.transaction);
    if (this.#beyond() !== undefined && this.#refused?.text !== this.room.text.toString()) rooms.workspace.rescue(entry, this.#typed("leaving"));
  }

  /** The file is not this room's text any more, so what is typed can go nowhere but its history. */
  #keepAsDraft(origin: contract.StatedOrigin = "typing"): Submission {
    return this.room.rooms.workspace.keep(this.room.entry, this.room.text.toString(), undefined, origin);
  }

  /**
   * The file has another document now, and says `file`. What this one says is
   * kept in its author's history if it is something else: here nobody knows which
   * of it the file ever had. Not twice, if a save said it.
   */
  keepUnless(file: string): void {
    const text = this.room.text.toString();
    if (this.room.rooms.readonly || text === file) return;
    if ((this.#sent?.typed.text ?? this.#said) !== text) void this.#keepAsDraft().settled.catch(() => undefined);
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
import type { askWithNoEnd, unsavedThrough } from "./room.harness";

declare namespace RoomStore {
  /**
   * What is typed is unsaved until the backend has it, whoever's save that was,
   * or the service, which gives it to the backend. Refused, it still is, whether
   * or not the service has it.
   */
  export type Unsaved = [
    Expect<Invoke<typeof unsavedThrough, [["type", "save"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "wait"]]>, "=", [true, true, true]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "a classmate saves it"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "the service is back"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "the service is back"]]>, "=", [true, true, true]>,
  ];

  /**
   * What never gets into the file is no reason to go on asking the backend: for
   * as long as the page is open, it asks at most a few times a minute.
   */
  export type AskedWithNoEnd = Table<
    typeof askWithNoEnd,
    [
      [args: [{}], expected: { isOften: false }],
      [args: [{ readonly: true }], expected: { isOften: false }],
    ]
  >;
}
