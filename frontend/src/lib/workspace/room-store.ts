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
 * One per room, made by the room (`room.svelte.ts`).
 */
import * as Y from "yjs";

import { lineFeeds } from "../line-ends";
import type { contract, Submission } from "../wsfs";
import { fromBase64 } from "../wsfs/bytes";
import { INCOMPLETE, OTHER_DOCUMENT } from "../wsfs/contract";
import { NotStored } from "../wsfs/transport";
import type { Room } from "./room.svelte";

/**
 * How long the document and its file go unchanged before one is compared with
 * the other, in ms, and up to as long again at random, since one member's
 * save is enough. Longer than a healthy save takes, shorter than what the
 * toolbar calls late (`saved.ts`).
 */
const QUIET_MS = 2_000;
/** The most `#askAgainLater` waits, before its up to as much again. */
const LONGEST_ASK_MS = 15_000;
/** How long a save may wait for its answer: a day away from a network. */
const ANSWERED_WITHIN_MS = 24 * 60 * 60 * 1000;
/** Updates held one by one before they are made into one: somebody who only reads the file never saves them. */
const MANY = 500;

const NOTHING = new Uint8Array([0, 0]);
const asOne = (updates: Uint8Array[]): Uint8Array =>
  updates.length > 1 ? Y.mergeUpdates(updates) : (updates[0] ?? NOTHING);

/** Whether an update brings no character, though it may take some out. */
const bringsNothing = (update: Uint8Array) => update[0] === 0;

/** What the server keeps as `\ufffd`, since no column holds it: U+0000, and half of a character (`backend/utils/storable.py`). */
const UNSTORABLE = /[\0\p{Surrogate}]/gu;

const asKept = (text: string) => lineFeeds(text).replace(UNSTORABLE, "\ufffd");
/** Whether `stored`, a file's text, is `text` as the server keeps it. A file nobody has written since it was opened may have other line ends. */
export const isStoredAs = (text: string, stored: string): boolean => stored === text || asKept(stored) === asKept(text);

/** One room's saving. See `Room.send`. */
export class RoomStore {
  constructor(readonly room: Room) {}

  /** What the document took in, but for what the server sent, and no save has carried. */
  #unsaved: Uint8Array[] = [];
  /** What the saves with no answer yet carried. */
  readonly #unanswered = new Map<contract.Transaction, Uint8Array>();
  /** What the last save said, until the server is known to have taken it. If it doesn't, that text is kept (`Mutations.keepTextOf`). */
  #untaken: string | undefined;
  /** The text the server last refused: it is not asked to take that twice. */
  #offered: string | undefined;
  /** Since when the server has refused what is here. */
  #refusedAt: number | undefined;

  /** When the document or its file last changed. */
  #changedAt = Date.now();
  #quietTimer: ReturnType<typeof setTimeout> | undefined;
  #asks = 0;

  get #isReadonly(): boolean {
    return this.room.rooms.readonly;
  }

  /**
   * The server said what it has, and this document has all of that: what it has
   * beyond it is unsaved, and nothing else is. That is what a page that died had
   * not saved, what reached the room and no file, and what a save that was
   * refused, or never heard of again, had carried.
   *
   * Deletions name no characters of their own, so an update holds every one
   * there ever was, on either side, and those are compared.
   */
  begin({ state, update }: contract.OpenedDocument): void {
    this.noteChange();
    if (this.#isReadonly) return;
    const { doc } = this.room;
    const missing = Y.encodeStateAsUpdate(doc, fromBase64(state));
    const isAllThere =
      bringsNothing(missing) && Y.equalDeleteSets(Y.createDeleteSetFromStructStore(doc.store), Y.decodeUpdate(fromBase64(update)).ds);
    this.#unsaved = isAllThere ? [] : [missing];
  }

  /** The document took `update` in, from whoever. */
  noteUpdate(update: Uint8Array): void {
    if (!this.#isReadonly) this.#unsaved.push(update);
    this.noteChange();
  }

  /**
   * The document changed, or its file: once both have been still for a while,
   * the file is made to say what the room does.
   *
   * WHOEVER MADE AN EDIT SAVES IT, and that alone can leave the file short: a
   * page may die with its typing in the room and in no save. So whoever has
   * the room open looks, and the first to look saves.
   */
  noteChange(): void {
    this.#changedAt = Date.now();
    this.#lookOnceQuiet();
  }

  /** For a room on its way out. */
  stopLooking(): void {
    clearTimeout(this.#quietTimer);
  }

  #lookOnceQuiet(wait = QUIET_MS): void {
    clearTimeout(this.#quietTimer);
    if (this.room.isClosing) return;
    this.#quietTimer = setTimeout(() => this.look(), wait * (1 + Math.random()));
  }

  /** Ask again, less often each time: a host that comes back has a class asking. */
  askAgainLater(): void {
    this.#asks += 1;
    this.#lookOnceQuiet(Math.min(QUIET_MS * 2 ** this.#asks, LONGEST_ASK_MS));
  }

  /** Compare the document with its file now, and see to it that they say the same. */
  look(): void {
    void this.#see().catch(() => this.askAgainLater());
  }

  async #see(): Promise<void> {
    const { room } = this;
    const { workspace } = room.rooms;
    if (!room.ready || room.replacement !== undefined || room.isClosing) return;
    // The answer may change the file, and announces nothing. Nor is there anything to compare while more is to come.
    if (workspace.unansweredSince(room.entry) !== undefined || !room.isCaughtUp) return this.#lookOnceQuiet();
    if (await this.#isInTheFile()) {
      this.#asks = 0;
      this.#untaken = this.#offered = undefined;
      if (this.#unsaved.length > MANY) this.#unsaved = [asOne(this.#unsaved)];
      return;
    }
    // With nothing to save, one of the two lacks something, and this finds out which.
    if (this.#unsaved.length === 0) await room.catchUp();
    if (this.#unsaved.length > 0 && this.#offered !== room.text.toString()) return void this.send();
    this.askAgainLater();
  }

  async #isInTheFile(): Promise<boolean> {
    const { room } = this;
    const stored = await room.textAt(room.rooms.token(room.entry));
    return stored === undefined || isStoredAs(room.text.toString(), stored);
  }

  /**
   * Since when this room has held text that is not its file's, and that is
   * still to be saved or was refused.
   *
   * The file is looked at because this room's own saves do not decide it:
   * another member's carries this one's work as well.
   */
  unsavedSince(): number | undefined {
    if (this.#isReadonly) return undefined;
    const path = this.room.rooms.path(this.room.entry);
    const file = path === undefined ? undefined : this.room.rooms.workspace.readConfirmed(path);
    if (file?.kind !== "text") return this.#refusedAt;
    if (isStoredAs(this.room.text.toString(), file.text)) return undefined;
    return this.#refusedAt ?? (this.#unsaved.length ? this.#changedAt : undefined);
  }

  /** What `Room.send` does. */
  send(): Submission {
    const { room } = this;
    if (room.replacement !== undefined) return this.#keepAsDraft();
    const askedAt = Date.now();
    const text = room.text.toString();
    const update = asOne(this.#unsaved);
    this.#unsaved = [];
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
        if (answer.reason !== INCOMPLETE) {
          this.#refusedAt ??= askedAt;
          this.#offered = text;
        }
        if (answer.reason === OTHER_DOCUMENT) void room.catchUp();
        this.noteChange();
      },
      async (reason) => {
        if (reason instanceof NotStored) this.#unsaved.unshift(update);
        // Sent again by itself until it is answered, with nobody told what the answer was.
        else await room.rooms.workspace.answered(transaction, ANSWERED_WITHIN_MS);
        this.#unanswered.delete(transaction);
        this.askAgainLater();
      },
    );
    return { transaction, settled };
  }

  /** The room is being put down, or the page is going: nobody here will look again. */
  sendWhatIsLeft(): void {
    if (this.#unsaved.length && this.unsavedSince() !== undefined && this.room.replacement === undefined) this.send();
  }

  /**
   * The page is going, with typing the server has not answered for: all of it
   * is sent once more in a request that outlives the page, and noted on this
   * machine for the next visit (`Workspace.rescue`).
   */
  rescue(): void {
    const { document, replacement } = this.room;
    if (document === undefined || replacement !== undefined) return;
    const unsaved = this.unsavedSince() === undefined ? [] : this.#unsaved;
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
    if (this.#isReadonly || isStoredAs(text, file)) return;
    if (this.#untaken !== text) void this.#keepAsDraft().settled.catch(() => undefined);
    this.room.rooms.wentToHistory(this.room.entry);
  }

  /** What `Room.standDown` keeps before the room goes quiet: the text it was showing, as a draft, if it was showing any. */
  async keepWhatWasShowing(): Promise<void> {
    if (this.room.ready && this.room.text.length > 0) await this.#keepAsDraft().settled;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { unsavedThrough } from "./room.harness";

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
  /** Text is unsaved until the file says it, whoever's save that was; refused, it still is. */
  export type Unsaved = [
    Expect<Invoke<typeof unsavedThrough, [["type", "save"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "wait"]]>, "=", [true, true, true]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "a classmate saves it"]]>, "=", [true, false]>,
  ];
}
