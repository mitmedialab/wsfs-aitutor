/**
 * One file's shared document, for the widget and for the suite.
 *
 * THE DOCUMENT IS THE BACKEND'S (`backend/wsfs/documents.py`), and what is here
 * is a copy that may be ahead of it by what was just typed, or behind it for a
 * moment. The two have three ways to one another:
 *
 *   - it is asked for as the file is opened, and whenever a write may have
 *     been missed (`catchUp`);
 *   - every write anybody makes comes with what it changed in it, on the
 *     workspace's event stream (`hear`);
 *   - what is typed here is saved (`room-store.ts`).
 *
 * IT IS OF ONE DOCUMENT, by name (`Room.document`): nothing of another is ever
 * merged into it, or everything would be there twice. When the file turns out to
 * have another one, this room is over, and gives way to a new one
 * (`Rooms.goOnIn`).
 *
 * That is all a file needs. The collaboration service is joined besides
 * (`#letIn`), whenever it can be, and brings what others type as they type it.
 * Nothing waits for it. It may lose what it holds, too: every browser that joins
 * brings it what it lacks, under the same ids, so nothing is said twice.
 *
 * The `Room` class is here. Beside it: `rooms.ts` (`Rooms`, every room a
 * workspace holds), `room-types.ts` (what a room is given and what it
 * answers), `room-text.ts` (a shared text made to say something),
 * `room-store.ts` (saving) and `room-record.ts` (every update logged, for
 * browser checks).
 */
import * as Y from "yjs";

import { lineFeeds } from "../line-ends";
import type { contract, Submission } from "../wsfs";
import { fromBase64, toBase64 } from "../wsfs/bytes";
import { jitter } from "../wsfs/loop";
import { record } from "./room-record";
import { LONGEST_ASK_MS, RoomStore } from "./room-store";
import { CONTENT } from "./room-text";
import type { Copy, Provider, Replacement } from "./room-types";
import type { Rooms } from "./rooms";

export type { Enter, Persist, Provider, Replacement } from "./room-types";

/**
 * How long to leave between tries at asking for the document, doubling from
 * the first to the last. A person is looking at the file, so not for long,
 * even though every open file on every page asks at this pace while the
 * backend is away.
 */
const ASK_AGAIN = { minMs: 1_000, maxMs: LONGEST_ASK_MS };

/** How long the backend may take to answer before a file is opened on this machine's own copy of it, though it says something else. */
const COPY_AFTER_MS = 1_500;

/** The origin of what the backend sent: it has that, so it needs no saving. */
const THE_FILE = Symbol("the file");
/** The length of a state vector that has nobody in it. */
const NOTHING_KNOWN = 1;

/** A file's room while it has this document. The service carries both to the backend as one name (`name_room` in `backend/wsfs/collaboration/protocol.py`). */
const nameRoom = (entry: string, document: string) => `${entry}-${document}`;

/** One file's room, and what it knows about the file underneath it. */
export class Room {
  readonly doc = new Y.Doc();

  /**
   * Whether an editor may bind to this room's text.
   *
   * FALSE UNTIL THERE IS A DOCUMENT, the backend's or this machine's own copy
   * (or an empty one, of a file just made), and that is the whole reason it
   * exists. `EditorBinding` makes the editor say whatever the `Y.Text` says the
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
  /** The last version of the file that this document is known to have. */
  #at: contract.Version | undefined;

  #opening: Promise<void> | undefined;
  #endOpening: (() => void) | undefined;

  #provider: Provider | undefined;
  #leave: (() => void) | undefined;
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
    this.doc.on("update", (_: Uint8Array, origin: unknown) => {
      if (origin !== THE_FILE) this.#roomStore.noteChange();
    });
    if (opened === undefined) return;
    this.#takeIn(opened);
    this.#roomStore.begin();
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
   * is there again, then all the backend has beyond it. Nobody waits for that where
   * the copy says what the file does already, or where the file was just made and
   * is empty (`Rooms.documentOf`). Nor for long where the backend can't be reached: whatever the
   * copy lacks comes later, as anybody's typing would.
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
      this.#roomStore.noteCopy();
      if (this.#saysWhatTheFileDoes()) this.#letIn();
      else if (this.doc.store.clients.size > 0) setTimeout(() => this.#letIn(), COPY_AFTER_MS);
    }
    await this.catchUp();
    this.#letIn();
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
   * An editor may be bound, and the collaboration service is joined, for as
   * long as the room lasts: the provider connects whenever it can. Never for a
   * room put down meanwhile, as when its file is closed while it opens: nothing
   * would put it down again, and its person would be seen in the file for as
   * long as the page is open.
   */
  #letIn(): void {
    if (this.ready || this.isClosing || this.replacement !== undefined || this.document === undefined) return;
    this.ready = true;
    const { provider, leave } = this.rooms.enter(nameRoom(this.entry, this.document), this.doc, this.rooms.readonly);
    this.#provider = provider;
    this.#leave = leave;
    this.#roomStore.look();
    this.#endOpening?.();
  }

  /**
   * The server says the file is at `version`. `update` is what that write
   * changed in its `document`. It has to be asked for if that isn't this one, if
   * the write was long, or bytes, or if this browser was not there to hear of it.
   */
  hear(version: contract.Version, document?: string, update?: string): void {
    if (update !== undefined && document === this.document) {
      const isNext = this.#at !== undefined && this.isCaughtUp;
      this.#hear(update);
      this.#at = version;
      if (isNext) this.rooms.workspace.know(this.entry, version, this.#roomStore.storedText);
    } else if (version !== this.#at) void this.catchUp();
  }

  /**
   * Take in all that the file's document has beyond this one, and know from
   * then on what this one has beyond it (`RoomStore`). Asks until the
   * backend answers, and once more if there was something new to hear of
   * meanwhile.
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
      const { state } = this.#roomStore;
      const opened = await workspace.openDocument(this.entry, toBase64(state));
      if (this.isClosing) return;
      // All of it, since nobody has any of it here.
      if (this.document !== undefined && this.document !== opened.document) return this.rooms.goOnIn(this, opened);
      this.#takeIn(opened);
      if (state.length > NOTHING_KNOWN && this.#roomStore.forgetsAfter(opened)) return await this.#ask();
      this.#roomStore.begin();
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

  /** What the backend has of this document beyond what is here. */
  #takeIn(opened: contract.OpenedDocument): void {
    if (this.document === undefined) void this.#keepAs(opened.document);
    this.#hear(opened.update);
    this.#at = opened.version;
  }

  #hear(update: string): void {
    const bytes = fromBase64(update);
    Y.applyUpdate(this.doc, bytes, THE_FILE);
    this.#roomStore.hear(bytes);
  }

  /** Whether everything heard of the file is in this document. */
  get isCaughtUp(): boolean {
    return this.#asked === this.#missed;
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

  /** Since when it has held what isn't in the file, and this person, who may only read, can't save. */
  notInFileSince(): number | undefined {
    return this.#roomStore.notInFileSince();
  }

  /**
   * Whether what others type can arrive right now. Asked rather than
   * watched: not every service says when its connection drops.
   */
  get isLive(): boolean {
    return this.#provider?.synced ?? false;
  }

  /** Who else is here, for whatever draws carets and cursors: there from the moment the room is `ready`, if the service carries it. */
  get awareness(): unknown {
    return this.#provider?.awareness;
  }

  /** Save what the document took in since it was last saved, as a version. */
  send(): Submission {
    return this.#roomStore.send();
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
    this.#roomStore.keepWhatWasShowing();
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
      this.#roomStore.keepUnless(next.text.toString());
      this.#giveWay(next);
    }
    this.#endOpening?.();
    this.#provider?.destroy();
    this.#leave?.();
    this.#provider = this.#leave = undefined;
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
  leaveAfterTyping,
  leaveInTheMiddle,
  openAFileFromWindows,
  openAtOnce,
  openOnThisMachinesCopy,
  outlastAnOutage,
  outliveAClassmate,
  readAlone,
  restoreAVersion,
  shutAgainAtOnce,
  typeAfterTheServerWentBack,
  typeWhileTheServiceIsAway,
  watchAClassmate,
  watchManyType,
  workWithNoService,
} from "./room.harness";

declare namespace Room {
  /**
   * A file needs no service: it is opened, typed in, saved and read, by
   * somebody who may only read too, and everybody sees every version as it is
   * made, also when what changed is too long to be sent to everybody. A save has
   * only what was typed, not what the backend sent. The room has it all once
   * there is one, and is no reason for another version.
   */
  export type NoService = Table<
    typeof workWithNoService,
    [
      [args: [{}], expected: WorkedWithNoService],
      [args: [{ mostUpdate: 10 }], expected: WorkedWithNoService],
    ]
  >;
  type WorkedWithNoService = {
    file: "a\nmine\ntheirs\nwritten\nlast\n";
    meanwhile: ["a\nmine\ntheirs\nwritten\n", "a\nmine\ntheirs\nwritten\n", "a\nmine\ntheirs\nwritten\n"];
    isOnlyItsOwn: true;
    room: "a\nmine\ntheirs\nwritten\nlast\n";
    versions: 5;
  };

  /** A file whose lines end as on Windows has line feeds on every page. It is as it was until somebody types, and nobody takes that for something still to be saved. */
  export type FromWindows = Expect<
    Invoke<typeof openAFileFromWindows, []>,
    "=",
    { opened: { page: "a\nb\n"; file: "a\r\nb\r\n"; versions: 1; unsaved: false; asked: 1 }; typed: { page: "a\nb\nc\n"; file: "a\nb\nc\n"; versions: 2; unsaved: false } }
  >;

  /** Somebody who may only read sees all the file says, though they are alone in a room that is behind it and may not bring it up. */
  export type ReaderAlone = Expect<
    Invoke<typeof readAlone, []>,
    "=",
    { opened: "a\ntyped\n"; room: "a\n"; then: "a\ntyped\nwritten\n"; unsaved: false }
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
   * Nobody waits for the backend where this machine's copy says what the file
   * does, or where there is nothing to wait for.
   */
  export type OpensAtOnce = Expect<
    Invoke<typeof openAtOnce, []>,
    "=",
    { isOpen: ["same", "made"]; made: "typed\n"; isSaved: true }
  >;

  /**
   * THE FILE HAS ANOTHER DOCUMENT, with the same text or an older one: nothing
   * is in it twice, whatever the page and its machine have of the first. The page
   * goes on in the second. What it said that the file doesn't is in its author's
   * history, once, and they are told; not what somebody who may only read had.
   */
  export type AnotherDocument = Table<
    typeof goOnInAnotherDocument,
    [
      [args: [{ types: true }], expected: { page: "a\nb\n"; file: "a\nb\n"; history: ["a\nb\ntyped\n"]; told: 1; then: "a\nb\non\n"; isTheSame: true; isSaved: true }],
      [args: [{ isWritten: true }], expected: { page: "a\nb\nwritten\n"; file: "a\nb\nwritten\n"; history: ["a\nb\n"]; told: 1; then: "a\nb\nwritten\non\n"; isTheSame: true; isSaved: true }],
      [args: [{ isOlder: true; types: true }], expected: { page: "a\n"; file: "a\n"; history: ["a\nb\ntyped\n"]; told: 1; then: "a\non\n"; isTheSame: true; isSaved: true }],
      [args: [{ gone: "and back" }], expected: { page: "a\nb\n"; file: "a\nb\n"; history: ["a\nb\ntyped\n"]; told: 1; then: "a\nb\non\n"; isTheSame: true; isSaved: true }],
      [
        args: [{ gone: "and back before the backend" }],
        expected: { page: "a\nb\n"; file: "a\nb\n"; history: ["a\nb\ntyped\nand offline\n"]; told: 1; then: "a\nb\non\n"; isTheSame: true; isSaved: true },
      ],
      [args: [{ readonly: true; isWritten: true }], expected: { page: "a\nwritten\n"; file: "a\nwritten\n"; history: []; told: 0; then: "a\nwritten\n"; isTheSame: true; isSaved: true }],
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

  /** Whoever has a file open knows what it says at every version, and asks for none. */
  export type KnowsEveryVersion = Expect<Invoke<typeof watchAClassmate, []>, "=", { asked: 0; isKnown: true }>;

  /** However much others type while nobody saves it, a page that takes note of it is not held up, and saves it. */
  export type ManyType = Expect<Invoke<typeof watchManyType, []>, "=", { isHeldUp: false; file: 10_002 }>;

  /** A version put back from here is in the room as well, however late the server hears of it. */
  export type CatchUpAfterOwnWrite = Expect<
    Invoke<typeof restoreAVersion, []>,
    "=",
    { file: "first\n"; room: "first\n"; page: "first\n" }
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
    { meanwhile: "a\ntyped\n"; file: "a\ntyped\nwritten\n"; room: "a\ntyped\nwritten\n"; page: "a\ntyped\nwritten\n" }
  >;

  /**
   * What is in the room and in no save is saved by whoever has the file open,
   * though nobody there made an edit; until then the page says so. Never by
   * somebody who may only read, who is told that it isn't in the file. A server that takes nothing is asked a few
   * times, not for ever, and the page goes on saying so.
   */
  export type AnotherPagesTyping = Table<
    typeof outliveAClassmate,
    [
      [args: [{}], expected: { file: "a\ntyped\n"; saves: 1; saidMeanwhile: true; saidAtTheEnd: false; isNotInTheFile: false }],
      [args: [{ readonly: true }], expected: { file: "a\n"; saves: 0; saidMeanwhile: false; saidAtTheEnd: false; isNotInTheFile: true }],
      [args: [{ isRefused: true }], expected: { file: "a\n"; saves: 1; saidMeanwhile: true; saidAtTheEnd: true; isNotInTheFile: false }],
    ]
  >;

  /** What the server turns out to lack is sent again with the next word, and is there once. */
  export type AfterTheServerWentBack = Table<
    typeof typeAfterTheServerWentBack,
    [
      [args: [{}], expected: { file: "a\ntyped\nand more\n"; page: "a\ntyped\nand more\n" }],
      [args: [{ isCut: true }], expected: { file: "a\ntyped\nand more\n"; page: "a\ntyped\nand more\n" }],
    ]
  >;

  /** A page that goes while it is still being worked out what the backend has says that something is unsaved, and leaves it behind. */
  export type LeftInTheMiddle = Table<
    typeof leaveInTheMiddle,
    [
      [args: ["a classmate's save"], expected: { said: true; file: "a\ntheirs\nmine\n"; then: "a\ntheirs\nmine\n" }],
      [args: ["a refusal"], expected: { said: true; file: "a\nsaved\nmine\n"; then: "a\nsaved\nmine\n" }],
      [args: ["a refusal, and silence"], expected: { said: true; file: "a\n"; then: "a\nsaved\nmine\n" }],
    ]
  >;

  /**
   * As the page goes, what the server has not answered for is sent in a request
   * that outlives it -- that, and not the whole document, since a browser takes
   * little from a page that is going -- and noted on this machine. Got there or
   * not, it is in the file once.
   */
  export type AsThePageGoes = Table<
    typeof leaveAfterTyping,
    [
      [
        args: [{}],
        expected: {
          asked: [{ keepalive: true; carries: "typed last\n" }];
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
          asked: [{ keepalive: true; carries: "typed last\n" }];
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
