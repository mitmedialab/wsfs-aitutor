/**
 * One file's shared document, for the widget and for the suite.
 *
 * HOCUSPOCUS HAS THE DOCUMENT and merges what people type in it (`hocuspocus/`).
 * What is here is this page's copy, which goes on by itself while Hocuspocus is
 * away. A page that can't reach it has the server instead, which keeps what
 * Hocuspocus last had and what others typed since (`catchUp`), and which is
 * told all that is typed here in any case (`room-store.ts`).
 *
 * IT IS OF ONE DOCUMENT, by name (`Room.document`): nothing of another is ever
 * merged into it, or everything would be there twice. When the file turns out to
 * have another one, this room is over, and gives way to a new one
 * (`Rooms.goOnIn`).
 *
 * The `Room` class is here. Beside it: `rooms.ts` (`Rooms`, every room a
 * workspace holds), `room-types.ts` (what a room is given and what it
 * answers), `seed.ts` (how a document begins), `room-text.ts` (a shared text
 * made to say something), `room-store.ts` (saving) and `room-record.ts` (every
 * update logged, for browser checks).
 */
import * as Y from "yjs";

import { lineFeeds } from "../line-ends";
import type { contract, Submission } from "../wsfs";
import { fromBase64 } from "../wsfs/bytes";
import { jitter } from "../wsfs/loop";
import { record } from "./room-record";
import { LONGEST_ASK_MS, RoomStore, type Refusal } from "./room-store";
import { CONTENT } from "./room-text";
import type { Copy, Provider, Replacement } from "./room-types";
import type { Rooms } from "./rooms";
import { isAsItBegan, seedOf } from "./seed";

export type { Enter, Persist, Provider, Replacement, Told } from "./room-types";

/**
 * How long to leave between tries at asking for the document, doubling from
 * the first to the last. A person is looking at the file, so not for long,
 * even though every open file on every page asks at this pace while the
 * backend is away.
 */
const ASK_AGAIN = { minMs: 1_000, maxMs: LONGEST_ASK_MS };

/** How long the backend may take to answer before a file is opened on this machine's own copy of it, though it says something else. */
const COPY_AFTER_MS = 1_500;

/** The origin of what the server has already: it needs no saving. */
const THE_FILE = Symbol("the file");

/** What Hocuspocus knows a file's document by. */
const nameRoom = (entry: string, document: string) => `${entry}-${document}`;

/** One file's room, and what it knows about the file underneath it. */
export class Room {
  readonly doc = new Y.Doc();

  /**
   * Whether an editor may bind to this room's text.
   *
   * FALSE UNTIL THERE IS A DOCUMENT: the server's, this machine's own copy, or
   * one that begins here (`seed.ts`). That is the whole reason it exists. `EditorBinding` makes the editor say whatever the `Y.Text` says the
   * moment it is constructed, so bound too early it shows an empty file, and
   * what is typed there is typed in the wrong place.
   */
  ready = $state(false);

  /**
   * Set once the file stopped being text this room could show.
   *
   * Terminal, and not a repair: a room holding a `Y.Text` has nothing to merge
   * bytes into. What the user is looking at is now a picture of a file that no
   * longer exists, and this is what says so.
   */
  replacement = $state<Replacement | undefined>(undefined);

  /** The name of its document, once that is known: always, in a room that is `ready`. */
  document: string | undefined;

  #giveWay!: (next: Room) => void;
  /** The room that whoever shows this one shows from then on, if the file is ever given another document. */
  readonly next = new Promise<Room>((resolve) => (this.#giveWay = resolve));

  /** The writes heard of that this document may lack, and how many of them were asked after. */
  #missed = 0;
  #asked = 0;
  #asking: Promise<void> | undefined;

  #opening: Promise<void> | undefined;
  #endOpening: (() => void) | undefined;

  #provider: Provider | undefined;
  /** This machine's copy, once the document has a name to keep it under. */
  #copy: Copy | undefined;

  /** What is typed here, saved: see `room-store.ts`. */
  readonly #roomStore = new RoomStore(this);

  /** `opened`: all of the file's document, where it is known already. The room is then open. */
  constructor(
    readonly entry: string,
    readonly rooms: Rooms,
    opened?: contract.OpenedDocument,
  ) {
    if (import.meta.env?.DEV && typeof window !== "undefined" && (window as unknown as { __record?: boolean }).__record) record(entry, this.doc);
    this.doc.on("update", (_: Uint8Array, origin: unknown, __: Y.Doc, transaction: Y.Transaction) => {
      if (origin !== THE_FILE) this.#roomStore.noteChange(transaction);
    });
    if (opened === undefined) return;
    this.#takeIn(opened);
    this.#letIn();
  }

  /** The shared text an editor binds to. Bind only once `ready`. */
  get text(): Y.Text {
    return this.doc.getText(CONTENT);
  }

  /** What the file says once all that is typed here is saved, if anybody can type here now. */
  get typedText(): string | undefined {
    return this.ready && !this.isClosing && this.replacement === undefined ? this.text.toString() : undefined;
  }

  /**
   * Resolves once an editor may be bound (`ready`), however long that takes,
   * or once it is clear that it never will be: the room is put down, the file is
   * no text any more, or it has another document than the one opened here.
   *
   * This machine's own copy comes first, so that what was typed and never saved
   * is there again, then all the server has beyond it. Nobody waits for that where
   * the copy says what the file does already, or where nobody has opened the file
   * yet, so that its document begins here. Nor for long where the server can't be
   * reached: whatever the copy lacks comes later, as anybody's typing would.
   */
  open(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return (this.#opening ??= new Promise((resolve) => {
      this.#endOpening = resolve;
      void this.#open();
    }));
  }

  async #open(): Promise<void> {
    const known = this.rooms.documentOf(this.entry);
    if (known !== undefined) {
      await this.#keepAs(known);
      const seed = this.doc.store.clients.size === 0 ? this.rooms.seedText(this.entry, known) : undefined;
      if (seed !== undefined) Y.applyUpdate(this.doc, seedOf(known, seed), THE_FILE);
      this.#roomStore.noteCopy();
      if (this.#saysWhatTheFileDoes()) this.#letIn();
      else if (this.doc.store.clients.size > 0) setTimeout(() => this.#letIn(), COPY_AFTER_MS);
    }
    await this.catchUp();
    this.#letIn();
  }

  /**
   * What this machine has of the documents that the file had before is kept in this
   * person's history, unless nobody typed there, or the file says the same: what a tab
   * that is gone had typed and not saved is nowhere else. Called before anybody can type
   * here: until then this room says what the file does. `former`: what the room before
   * this one said, and when that is stored.
   */
  async #keepFormers(former?: { text: string; isStored: Promise<void> }): Promise<void> {
    const { persist, readonly } = this.rooms;
    if (readonly) return;
    const now = this.text.toString();
    for (const document of persist.documentsOf(this.entry).filter((one) => one !== this.document)) {
      const doc = new Y.Doc();
      const copy = persist.keep(this.entry, document, doc);
      const isElsewhere = copy.handOver();
      await copy.whenLoaded;
      const text = doc.getText(CONTENT).toString();
      if (text === "" || text === now || isAsItBegan(document, doc)) isElsewhere();
      else (text === former?.text ? former.isStored : this.#roomStore.keepFormer(text)).then(isElsewhere, () => undefined);
      await copy.stop();
      doc.destroy();
    }
  }

  /** The document has this name: from here on it is kept on this machine, with what is there already. */
  #keepAs(document: string): Promise<void> {
    this.document = document;
    this.#copy = this.rooms.persist.keep(this.entry, document, this.doc);
    return this.#copy.whenLoaded;
  }

  /** As far as this browser knows. */
  #saysWhatTheFileDoes(): boolean {
    const path = this.rooms.path(this.entry);
    const file = path === undefined ? undefined : this.rooms.workspace.readCached(path);
    return file?.kind === "text" && lineFeeds(file.text) === this.text.toString();
  }

  /**
   * An editor may be bound, and Hocuspocus is joined, for as long as the room
   * lasts: the provider connects whenever it can. Never for a
   * room put down meanwhile, as when its file is closed while it opens: nothing
   * would put it down again, and its person would be seen in the file for as
   * long as the page is open.
   */
  #letIn(): void {
    if (this.ready || this.isClosing || this.replacement !== undefined || this.document === undefined) return;
    this.ready = true;
    // One that another room gives way to is told by that what became of its text.
    if (this.#opening !== undefined) void this.#keepFormers();
    this.#provider = this.rooms.enter(nameRoom(this.entry, this.document), this.doc, {
      over: () => void this.catchUp(),
      includes: (version) => this.#roomStore.include(version),
    });
    this.#endOpening?.();
  }

  /** The server says that the file is at `version`, and has this `document`: until somebody opens it, the one it will begin with. */
  hear(version: contract.Version, document = version, isAnew = false): void {
    this.#roomStore.hear(version, isAnew);
    if (document !== this.document) void this.catchUp();
  }

  /**
   * Take in all that the server has of the file's document. Asks until it
   * answers, and once more if there was something new to hear of meanwhile.
   */
  catchUp(): Promise<void> {
    this.#missed += 1;
    return (this.#asking ??= this.#askUntilAnswered().finally(() => (this.#asking = undefined)));
  }

  async #askUntilAnswered(): Promise<void> {
    let wait = ASK_AGAIN.minMs;
    while (this.#asked < this.#missed && !this.isClosing && this.replacement === undefined) {
      const asking = this.#missed;
      try {
        await this.#ask();
        this.#asked = asking;
        wait = ASK_AGAIN.minMs;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, jitter(wait)));
        wait = Math.min(wait * 2, ASK_AGAIN.maxMs);
      }
    }
  }

  async #ask(): Promise<void> {
    const { workspace } = this.rooms;
    try {
      const opened = await workspace.openDocument(this.entry);
      if (this.isClosing) return;
      // All of it, since nobody has any of it here.
      if (this.document !== undefined && this.document !== opened.document) return this.rooms.goOnIn(this, opened);
      this.#takeIn(opened);
    } catch (reason) {
      /**
       * A file that holds bytes has no document, and reading it is how a room
       * finds out that it is over: nothing in a version says which it names.
       */
      const version = this.rooms.token(this.entry);
      const payload = version === null ? undefined : await this.#payloadAt(version);
      if (version === null || payload?.kind !== "binary") throw reason;
      this.standDown(payload.mime);
    }
  }

  #takeIn({ document, version, seed, updates }: contract.OpenedDocument): void {
    if (this.document === undefined) void this.#keepAs(document);
    const stored = new Y.Doc();
    if (seed != null) Y.applyUpdate(stored, seedOf(document, seed));
    for (const update of updates)
      try {
        Y.applyUpdate(stored, fromBase64(update));
      } catch (problem) {
        // The text it was saved with is a version of the file: nothing is lost by going on, as Hocuspocus does.
        console.warn(`${this.entry}: an update can't be read, and is left out`, problem);
      }
    const all = Y.encodeStateAsUpdate(stored);
    stored.destroy();
    Y.applyUpdate(this.doc, all, THE_FILE);
    this.#roomStore.hasStored(all, version);
  }

  /** Whether everything heard of the file is in this document, or nothing more will be, since the file is something else now. */
  get isCaughtUp(): boolean {
    return this.#asked === this.#missed || this.replacement !== undefined;
  }

  /** The file at `version`, from the workspace's cache where that is what it shows. */
  async #payloadAt(version: contract.Version) {
    const path = this.rooms.token(this.entry) === version ? this.rooms.path(this.entry) : undefined;
    const shown = path === undefined ? undefined : await this.rooms.workspace.read(path);
    return shown ?? (await this.rooms.workspace.at(this.entry, version));
  }

  /** Since when this room has held something that isn't saved. See `RoomStore`. */
  unsavedSince(): number | undefined {
    return this.#roomStore.unsavedSince();
  }

  /** What the server would not take of what is on screen, if it said so. */
  refusal(): Refusal | undefined {
    return this.#roomStore.refusal();
  }

  /** Of a file that is no text any more: what was last kept of it that says what is on screen, if anything does. */
  keptAs(): contract.Version | undefined {
    return this.#roomStore.keptAs();
  }

  /** Since when it has held what isn't in the file, and this person, who may only read, can't save. */
  notInFileSince(): number | undefined {
    return this.#roomStore.notInFileSince();
  }

  /** Whether what others type can arrive right now. */
  get isLive(): boolean {
    return this.#provider?.synced ?? false;
  }

  /** Whether Hocuspocus has all that is typed here. */
  get hasAll(): boolean {
    return this.#provider?.hasAll ?? false;
  }

  /** Who else is here, for whatever draws carets and cursors: there from the moment the room is `ready`. */
  get awareness(): unknown {
    return this.#provider?.awareness;
  }

  /** Save what is on screen, as a version, which says why (`origin`): a pause in the typing, unless it is given. */
  send(origin?: contract.StatedOrigin): Submission {
    return this.#roomStore.send(origin);
  }

  /** The page is going, with typing the server has not answered for. See `RoomStore.rescue`. */
  rescue(): void {
    this.#roomStore.rescue();
  }

  /**
   * The file stopped being this room's text, and the room goes quiet.
   *
   * WHAT WAS ON SCREEN IS PUT SOMEWHERE FIRST. A room holding a `Y.Text` has
   * nothing to merge bytes into and nothing to say about a file that is gone,
   * so this is terminal -- and terminal without keeping the text would mean a
   * deletion or a kernel's output silently taking work its author never
   * stored. Nobody chose that; it just happened to them.
   */
  standDown(mime: string | null): void {
    if (this.replacement !== undefined) return;
    this.#roomStore.keepWhatWasShowing(mime);
    this.replacement = { mime };
    this.#endOpening?.();
  }

  /**
   * Whether this room is on its way out.
   *
   * Set before the flush rather than after it, because the flush is the slow
   * part and shutting a tab and opening the same file again is something a
   * person does inside it. Anybody who finds this room in the register during
   * that window is finding one that is going, and must build its own.
   */
  isClosing = false;

  /**
   * Put the document down, having saved what is left and finished writing it.
   *
   * This machine's copy is written before the document is destroyed: what was
   * typed last may be nowhere else, and would go with the tab.
   *
   * `next`: the room of the document that the file has instead. Nothing typed
   * here can be saved then. What this room says and the file doesn't is kept in
   * the author's history, before anybody is shown the other.
   */
  async dispose(next?: Room): Promise<void> {
    this.isClosing = true;
    this.#roomStore.stopLooking();
    if (next === undefined) this.#roomStore.sendWhatIsLeft();
    else {
      // One that never showed anything has nothing of its person's: only this machine's copies may.
      const former = this.ready ? { text: this.text.toString(), isStored: this.#roomStore.keepUnless(next.text.toString()) } : undefined;
      void next.#keepFormers(former);
      this.#giveWay(next);
    }
    this.#endOpening?.();
    this.#provider?.destroy();
    this.#provider = undefined;
    await this.#copy?.stop();
    this.#copy = undefined;
    this.doc.destroy();
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. What they live in is `world.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  allGoOnInAnotherDocument,
  becomeBytes,
  goOnInAnotherDocument,
  hearOfAWriteAlone,
  leaveAfterTyping,
  leaveInTheMiddle,
  openAFileFromWindows,
  openAtOnce,
  openOnThisMachinesCopy,
  openPastAnUnreadableUpdate,
  outlastAnOutage,
  outliveAClassmate,
  readAlone,
  restoreAVersion,
  saveOverAVersionNotSeen,
  saveOverAWrite,
  shutAgainAtOnce,
  typeAfterTheServerWentBack,
  typeAtOnceWithNoService,
  typeWhileTheServiceIsAway,
  watchAClassmate,
  watchManyType,
  workWithNoService,
  writeWhileTwoType,
} from "./room.harness";

declare namespace Room {
  /**
   * A file needs no service: it is opened, typed in, saved and read, by
   * somebody who may only read too, and everybody sees every version as it is
   * made. A save has only what was typed, not what the backend sent. The document
   * has it all once the service is back, and that is no reason for another
   * version. What a program writes meanwhile is a version at once, and is in the
   * document, and on everybody's screen, once the service is back.
   */
  export type NoService = Expect<
    Invoke<typeof workWithNoService, []>,
    "=",
    {
      file: "a\nmine\ntheirs\nlast\nwritten\n";
      meanwhile: ["a\nmine\ntheirs\n", "a\nmine\ntheirs\n", "a\nmine\ntheirs\n"];
      isOnlyItsOwn: true;
      document: "a\nmine\ntheirs\nlast\nwritten\n";
      isEverywhere: true;
      versions: ["a\n", "a\nmine\n", "a\nmine\ntheirs\n", "a\nmine\ntheirs\nwritten\n", "a\nmine\ntheirs\nlast\nwritten\n"];
    }
  >;

  /**
   * WHAT IS WRITTEN WHOLE over a file that two people type in is in it once, and
   * so is all they type: with the service there, away, or killed before it had
   * stored the write or right after, before anybody was sent it. Nobody is sent it
   * before it is stored, however long that takes: they would bring it back, and it
   * would be merged once more.
   */
  export type WrittenWhileTwoType = Table<
    typeof writeWhileTwoType,
    [
      [args: [{}], expected: WrittenOnce<true>],
      [args: [{ isAway: true }], expected: WrittenOnce<true>],
      [args: [{ diesAfter: 80 }], expected: WrittenOnce<true>],
      [args: [{ diesAfter: 300 }], expected: WrittenOnce<false>],
      [args: [{ diesAfter: 1_000; isUnheard: true }], expected: WrittenOnce<true>],
    ]
  >;
  type WrittenOnce<Waited extends boolean> = { wasWaiting: Waited; file: "a mine mine after theirs theirs after written"; isEverywhere: true; isToTheLetter: true };

  /**
   * A page that has heard of a write and not been sent it doesn't put back what
   * was there before. While the service is away it goes on showing what it had,
   * says that it is saved and not live, has it saved once, and asks for the rest
   * less and less often.
   */
  export type SavedOverAWrite = Table<
    typeof saveOverAWrite,
    [
      [
        args: [{}],
        expected: { meanwhile: { page: "late: 2\ntyped\n"; toolbar: "Synced"; saves: 1; asksOften: false }; isPutBack: false; file: "late: 2\ntyped\n"; page: "late: 2\ntyped\n" },
      ],
      [
        args: [{ isAway: true }],
        expected: { meanwhile: { page: "late: 1\ntyped\n"; toolbar: "Saved, not live"; saves: 1; asksOften: false }; isPutBack: false; file: "late: 2\ntyped\n"; page: "late: 2\ntyped\n" },
      ],
    ]
  >;

  /** Whoever can't reach the service at all sees what was written all the same, once that is in the document. */
  export type WrittenBesideAPageAlone = Table<
    typeof hearOfAWriteAlone,
    [
      [args: [{}], expected: { file: "a written"; page: "a written"; isSaved: true }],
      [args: [{ readonly: true }], expected: { file: "a written"; page: "a written"; isSaved: true }],
      [args: [{ isTyping: true }], expected: { file: "a typed written"; page: "a typed written"; isSaved: true }],
    ]
  >;

  /**
   * Two people who type at once are both kept as they were, the one as a version
   * and the other beside the file, and then the file says what both make. That is
   * one more version, however long the service is away.
   */
  export type TypedAtOnce = Expect<
    Invoke<typeof typeAtOnceWithNoService, []>,
    "=",
    { versions: ["a", "a one", "a mine theirs"]; isEverywhere: true; unsaved: false; isToTheLetter: true; isSameOnceBack: true }
  >;

  /** A file whose lines end as on Windows has line feeds on every page. It is as it was until somebody types, and nobody takes that for something still to be saved. */
  export type FromWindows = Expect<
    Invoke<typeof openAFileFromWindows, []>,
    "=",
    { opened: { page: "a\nb\n"; file: "a\r\nb\r\n"; versions: 1; unsaved: false; asked: 1 }; typed: { page: "a\nb\nc\n"; file: "a\nb\nc\n"; versions: 2; unsaved: false } }
  >;

  /** Somebody who may only read sees all the file says, though they are alone with it and the service has not heard of it. It has soon after it is back. */
  export type ReaderAlone = Expect<
    Invoke<typeof readAlone, []>,
    "=",
    { opened: "a\ntyped\n"; document: "a\ntyped\n"; then: "a\ntyped\nwritten\n"; unsaved: false }
  >;

  /**
   * While the backend can't be reached a file is opened on this machine's own
   * copy of it, in however many tabs, with what was typed there last; and what is
   * typed in it then is in the file once, beside what others wrote.
   */
  export type ThisMachinesCopy = Expect<
    Invoke<typeof openOnThisMachinesCopy, []>,
    "=",
    { opened: ["a\ntyped before\n", "a\ntyped before\n"]; file: "a and more typed before written"; isEverybodyTold: true }
  >;

  /**
   * A page can hear of a version before its words. What it saves then is what its
   * author saw, and the file still says what everybody typed, though nobody types
   * again.
   */
  export type OverAVersionNotSeen = Expect<
    Invoke<typeof saveOverAVersionNotSeen, []>,
    "=",
    { screen: "a\n"; kept: "a\n"; isToTheLetter: true; file: "a\ntheirs\n"; document: "a\ntheirs\n"; pages: ["a\ntheirs\n", "a\ntheirs\n"] }
  >;

  /** One update that can't be read keeps nobody from the file, nor from what others typed. */
  export type PastAnUnreadableUpdate = Expect<
    Invoke<typeof openPastAnUnreadableUpdate, []>,
    "=",
    { opened: "a\ntheirs\n"; isCaughtUp: true; file: "a\ntheirs\nmine\n" }
  >;

  /**
   * Nobody waits for the backend where this machine's copy says what the file
   * does, or where nobody has opened the file yet: its document begins here then.
   */
  export type OpensAtOnce = Expect<
    Invoke<typeof openAtOnce, []>,
    "=",
    { isOpen: ["same", "never", "made"]; made: "typed\n"; isSaved: true }
  >;

  /**
   * THE FILE HAS ANOTHER DOCUMENT, with the same text or an older one: nothing
   * is in it twice, whatever the page and its machine have of the first. The page
   * goes on in the second. What it said that the file doesn't is in its author's
   * history, once, and they are told: also if it was a version before, which may be
   * gone with a backup, and nobody here can know. Not what somebody who may only
   * read had.
   */
  export type AnotherDocument = Table<
    typeof goOnInAnotherDocument,
    [
      [args: [{ types: true }], expected: { page: "a\nb\n"; file: "a\nb\n"; history: ["a\nb\ntyped\n"]; told: 1; isKept: true; then: "a\nb\non\n"; isTheSame: true; isSaved: true }],
      [args: [{ isWritten: true }], expected: { page: "a\nb\nwritten\n"; file: "a\nb\nwritten\n"; history: ["a\nb\n"]; told: 1; isKept: true; then: "a\nb\nwritten\non\n"; isTheSame: true; isSaved: true }],
      [args: [{ isOlder: true; types: true }], expected: { page: "a\n"; file: "a\n"; history: ["a\nb\ntyped\n"]; told: 1; isKept: true; then: "a\non\n"; isTheSame: true; isSaved: true }],
      [args: [{ gone: "and back" }], expected: { page: "a\nb\n"; file: "a\nb\n"; history: ["a\nb\ntyped\n"]; told: 1; isKept: true; then: "a\nb\non\n"; isTheSame: true; isSaved: true }],
      [
        args: [{ gone: "and back before the backend" }],
        expected: { page: "a\nb\nand offline\n"; file: "a\nb\nand offline\n"; history: ["a\nb\ntyped\n"]; told: 1; isKept: true; then: "a\nb\nand offline\non\n"; isTheSame: true; isSaved: true },
      ],
      [args: [{ readonly: true; isWritten: true }], expected: { page: "a\nwritten\n"; file: "a\nwritten\n"; history: []; told: 0; isKept: true; then: "a\nwritten\n"; isTheSame: true; isSaved: true }],
    ]
  >;
  export type AnotherDocumentForAll = Expect<
    Invoke<typeof allGoOnInAnotherDocument, []>,
    "=",
    { file: "0 1 2 a"; isEverybodyTold: true; isInHistory: true; toldOf: [1, 1, 1] }
  >;

  /**
   * Bytes over an open file: nobody types into it any more, from that moment,
   * and what was on screen is kept in its history, once, however long the server
   * takes to take it. Not for somebody who may only read.
   */
  export type Bytes = Table<
    typeof becomeBytes,
    [
      [args: [{}], expected: { became: "image/png"; kept: ["a\ntyped\n"]; opensAgain: false }],
      [args: [{ isBusy: true }], expected: { became: "image/png"; kept: ["a\ntyped\n"]; opensAgain: false }],
      [args: [{ readonly: true }], expected: { became: "image/png"; kept: []; opensAgain: false }],
    ]
  >;

  /** A file opened for a moment on this machine's copy, which is older: that is no version, and nobody is shown it. */
  export type ShutAgainAtOnce = Expect<Invoke<typeof shutAgainAtOnce, []>, "=", { shown: "a\nwritten since\n"; versions: 2 }>;

  /** Whoever has a file open knows what it says at every version. That is its author's own text, and is asked for once. */
  export type KnowsEveryVersion = Expect<Invoke<typeof watchAClassmate, []>, "=", { asked: 10; isKnown: true }>;

  /** However much others type while nobody saves it, a page that takes note of it is not held up, and the file says it. */
  export type ManyType = Expect<Invoke<typeof watchManyType, []>, "=", { isHeldUp: false; file: 10_002 }>;

  /** A version put back from here is in the document as well, however late the server hears of it. */
  export type CatchUpAfterOwnWrite = Expect<
    Invoke<typeof restoreAVersion, []>,
    "=",
    { file: "first\n"; document: "first\n"; page: "first\n" }
  >;

  /**
   * Once the backend is back, a room and its file say the same, though nothing
   * more happens to either.
   */
  export type HeardAfterAnOutage = Table<
    typeof outlastAnOutage,
    [
      [args: [{ seconds: 90 }], expected: { file: "a\ntyped\n"; page: "a\ntyped\n"; unsaved: false }],
      [args: [{ seconds: 10; fromOutside: true }], expected: { file: "a\nwritten\n"; page: "a\nwritten\n"; unsaved: false }],
    ]
  >;

  /** The file does not wait for the service, and nothing written meanwhile is lost, or said twice, when it is back. */
  export type TypedWithNoService = Expect<
    Invoke<typeof typeWhileTheServiceIsAway, []>,
    "=",
    { meanwhile: "a\ntyped\n"; file: "a\ntyped\nwritten\n"; document: "a\ntyped\nwritten\n"; page: "a\ntyped\nwritten\n" }
  >;

  /**
   * What somebody typed and never saved is saved by the service, and nobody need
   * do anything. If that dies before it has, whoever has the file open saves it,
   * though nobody there made an edit; until then the page says so. Never somebody
   * who may only read, who is told that it isn't in the file. A server that takes
   * nothing is asked once, not for ever, and the page goes on saying so.
   */
  export type AnotherPagesTyping = Table<
    typeof outliveAClassmate,
    [
      [args: [{}], expected: { file: "a\ntyped\n"; saves: 0; saidMeanwhile: false; saidAtTheEnd: false; isNotInTheFile: false }],
      [args: [{ isKilled: true }], expected: { file: "a\ntyped\n"; saves: 1; saidMeanwhile: true; saidAtTheEnd: false; isNotInTheFile: false }],
      [args: [{ isKilled: true; readonly: true }], expected: { file: "a\n"; saves: 0; saidMeanwhile: false; saidAtTheEnd: false; isNotInTheFile: true }],
      [args: [{ isKilled: true; isRefused: true }], expected: { file: "a\n"; saves: 1; saidMeanwhile: true; saidAtTheEnd: true; isNotInTheFile: false }],
    ]
  >;

  /**
   * What the server turns out to lack it is given again after the next word, by
   * the service or, if that is away, by the page. It is there once.
   */
  export type AfterTheServerWentBack = Table<
    typeof typeAfterTheServerWentBack,
    [
      [args: [{}], expected: BackAgain],
      [args: [{ isCut: true }], expected: BackAgain],
      [args: [{ isAlone: true }], expected: BackAgain],
      [args: [{ isAlone: true; isCut: true }], expected: BackAgain],
    ]
  >;
  type BackAgain = { file: "a\ntyped\nand more\n"; document: "a\ntyped\nand more\n"; page: "a\ntyped\nand more\n"; unsaved: false };

  /**
   * A page that goes while it is still being worked out what the backend has says
   * that something is unsaved, and leaves it behind. If the file doesn't say it
   * at once, the next page shows it, and the file says it once the service is back.
   */
  export type LeftInTheMiddle = Table<
    typeof leaveInTheMiddle,
    [
      [args: ["a classmate's save"], expected: { said: true; file: "a theirs"; page: "a mine theirs"; then: "a mine theirs" }],
      [args: ["a save beside the file"], expected: { said: true; file: "a mine saved"; page: "a mine saved"; then: "a mine saved" }],
      [args: ["a save beside the file, and silence"], expected: { said: true; file: "a"; page: "a mine saved"; then: "a mine saved" }],
    ]
  >;

  /**
   * As the page goes, what the server has not answered for is sent in a request
   * that outlives it -- what the screen says, and of the document that alone,
   * since a browser takes little from a page that is going -- and noted on this
   * machine. Got there or
   * not, it is in the file once.
   */
  export type AsThePageGoes = Table<
    typeof leaveAfterTyping,
    [
      [
        args: [{}],
        expected: {
          asked: [{ keepalive: true; says: "a\nsaved\ntyped last\n"; carries: "typed last\n" }];
          notes: 1;
          then: "a\nsaved\ntyped last\n";
          file: "a\nsaved\ntyped last\n";
          page: "a\nsaved\ntyped last\n";
          notesLeft: 0;
        },
      ],
      [
        args: [{ isLost: true }],
        expected: {
          asked: [{ keepalive: true; says: "a\nsaved\ntyped last\n"; carries: "typed last\n" }];
          notes: 1;
          then: "a\nsaved\n";
          file: "a\nsaved\ntyped last\n";
          page: "a\nsaved\ntyped last\n";
          notesLeft: 0;
        },
      ],
      [
        args: [{ isAllSaved: true }],
        expected: { asked: []; notes: 0; then: "a\nsaved\n"; file: "a\nsaved\n"; page: "a\nsaved\n"; notesLeft: 0 },
      ],
    ]
  >;
}
