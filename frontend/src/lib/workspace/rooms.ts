/**
 * Every room one workspace is holding (`Rooms`): opened, found, put down,
 * and told what the server says of their files. One room is `Room`, in
 * `room.svelte.ts`.
 */
import type { Change, contract, Workspace } from "../wsfs";
import { Room } from "./room.svelte";
import type { Enter, Persist } from "./room-types";

/**
 * Every room one workspace is holding, and the stream that feeds them.
 *
 * ONE subscription for all of them rather than one each: the stream is a fact
 * about the workspace, and a room that subscribed for itself would have to be
 * open before it could hear anything.
 */
export class Rooms {
  readonly byEntry = new Map<string, Room>();
  readonly #heard = new Map<string, Set<contract.Version>>();

  readonly #stopHearing: (() => void)[];

  constructor(
    readonly workspace: Workspace,
    readonly enter: Enter,
    readonly persist: Persist,
    /** This person may only read the workspace, so nothing here is ever stored for them. */
    readonly readonly = false,
    /** What was typed in a file could not be saved to it, and is in its history. */
    readonly wentToHistory: (entry: string) => void = () => {},
  ) {
    this.#stopHearing = [
      workspace.followDocuments(({ entry, version, document, isAnew }) => this.byEntry.get(entry)?.hear(version, document, isAnew)),
      workspace.readOpenFiles((entry) => (readonly ? undefined : this.byEntry.get(entry)?.typedText)),
      workspace.watch((changes) => {
        for (const change of changes) this.#tell(change);
      }),
    ];
  }

  /** A file that is deleted has no text any more. What is written in one comes as its document. */
  #tell(change: Change) {
    if (change.kind === "removal") this.byEntry.get(change.entry)?.standDown(null);
  }

  /** Every version that this page heard a file was at while it was open, however often it was closed since. One that comes back tells that the server was put back to a backup (`RoomStore.hear`). */
  heardOf(entry: string): Set<contract.Version> {
    const heard = this.#heard.get(entry) ?? new Set();
    this.#heard.set(entry, heard);
    return heard;
  }

  /** The version the workspace believes this entry's content is at. */
  token(entry: string): contract.Version | null {
    return this.workspace.entries().get(entry)?.content_version ?? null;
  }

  /** Where this entry lives, for the calls that name a file by its path. */
  path(entry: string): string | undefined {
    const index = this.workspace.index();
    return index.paths().find((path) => index.at(path)?.id === entry);
  }

  /**
   * Which document this file has, as far as this browser knows: THE ONE THE SERVER
   * TOLD IT OF, and not the one this machine has a copy of, which may be from before
   * the file was made again or the server put back to a backup. A file that nobody
   * has opened begins one, which is named after the version it is at (`seed.ts`). It
   * may turn out to have another by now, which the server says as it is opened.
   */
  documentOf(entry: string): string | undefined {
    const file = this.workspace.entries().get(entry);
    return file?.document ?? file?.content_version ?? undefined;
  }

  /**
   * What the file said at exactly the version its `document` is named after, if the
   * server has it at that still. Whoever begins a document makes the same
   * characters of that text (`seed.ts`). So never what is shown here instead: a
   * save or a write that waits has other characters, which would go by the names
   * of these, and no two pages could ever agree again.
   */
  seedText(entry: string, document: string): string | undefined {
    if (this.token(entry) !== document) return undefined;
    const file = this.workspace.cachedAt(entry, document);
    return file?.kind === "text" ? file.text : undefined;
  }

  /** The room open for this entry, if one is -- including one being put down. */
  get(entry: string): Room | undefined {
    return this.byEntry.get(entry);
  }

  /**
   * Open a file's room, however long that takes. Resolves to it once an editor
   * may be bound to it, and to nothing if the file is closed first, or is no
   * text any more. See `Room.open`.
   */
  async open(entry: string): Promise<Room | undefined> {
    const already = this.byEntry.get(entry);
    /** Never one that is being put down -- see `Room.isClosing`. */
    const room = already !== undefined && !already.isClosing ? already : new Room(entry, this);
    this.byEntry.set(entry, room);
    await room.open();
    const now = this.byEntry.get(entry);
    return now?.ready && !now.isClosing ? now : undefined;
  }

  /**
   * The file has another document than `room` is of, and `opened` is all of it.
   * Whoever shows the one shows the other from here on, and nobody types in
   * between: all of this happens at once.
   */
  goOnIn(room: Room, opened: contract.OpenedDocument): void {
    const next = new Room(room.entry, this, opened);
    this.byEntry.set(room.entry, next);
    void room.dispose(next);
  }

  /**
   * Put this file's room down: flush it, destroy it, and then take it out
   * of the register -- if it is still the one registered.
   *
   * Shutting a tab and opening the same file again inside the flush is
   * ordinary. The reopen builds a fresh room, because the closing one is
   * marked `isClosing`, and the close leaves that fresh room registered. See
   * `Rooms.ReopenWhileClosing`.
   *
   * What it still holds is saved first, and lands whether or not anybody opens
   * the file again. See `Rooms.ClosedWithSomethingUnsaved`.
   */
  async close(entry: string): Promise<void> {
    const room = this.byEntry.get(entry);
    if (room === undefined) return;
    await room.dispose();
    /**
     * ONLY IF IT IS STILL THIS ROOM.
     *
     * Closing flushes what the room was holding, which takes as long as a
     * write to storage takes, and shutting a tab and opening the same file
     * again is something a person does inside that. Deleting whatever was
     * registered by THEN deleted the room the reopen had just made: the file
     * ended up with a live room and an editor bound to it that the register
     * did not know about, so nothing told it when the file changed, and the next
     * close found nothing to close and never flushed it.
     */
    if (this.byEntry.get(entry) === room) this.byEntry.delete(entry);
  }

  /**
   * Put every room down and stop hearing the workspace. Resolves once every
   * room has been flushed or failed to be; never rejects. See
   * `Rooms.OneBrokenFlush`.
   */
  async dispose(): Promise<void> {
    for (const stop of this.#stopHearing) stop();
    /**
     * ALL of them, whatever any one of them does.
     *
     * Each room's last act is to flush what it is holding, and `Promise.all`
     * would abandon every flush after the first rejection -- so one room with
     * a store that had already gone would take the others' unsaved work with
     * it. Settled rather than all: put every one down, then carry on.
     */
    await Promise.allSettled(
      [...this.byEntry.values()].map((room) => room.dispose()),
    );
    this.byEntry.clear();
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. What they live in is `world.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { badAfternoons } from "./bad-afternoons.harness";
import type { openAfterOthersBegan, openOnAWaitingWrite, reopenWithNoDisk } from "./room-store.harness";
import type {
  closeWhileOpening,
  closeWithSomethingUnsaved,
  disposeWithOneBrokenFlush,
  loseTheFile,
  openAfterTypingOffline,
  openARoom,
  openBesideAProgram,
  openThroughAnOutage,
  openWhileSavesFail,
  reopenWhileClosing,
} from "./room.harness";

declare namespace Rooms {
  /**
   * WHATEVER GOES WRONG, NOTHING TYPED IS LOST OR SAID TWICE: two people,
   * one in two tabs, a third who may only read, a program that writes, a
   * service and a backend that go away and come back, a service that is
   * killed, a connection to it that brings nothing more and doesn't say so, lost
   * answers, pages that are closed or killed, and a file that gets another
   * document. What went wrong, on a few afternoons at random.
   */
  export type BadAfternoons = Table<
    typeof badAfternoons,
    [
      [args: [{ first: 1 }], expected: []],
      [args: [{ first: 1_001 }], expected: []],
      [args: [{ first: 2_001 }], expected: []],
      [args: [{ first: 3_001; isMadeAgain: true }], expected: []],
      [args: [{ first: 4_001; isMadeAgain: true }], expected: []],
    ]
  >;

  /**
   * And afternoons that are mostly about the person with TWO TABS ON ONE COMPUTER, which
   * share an outbox: each finds the other's saves there and sends them, hears late that
   * they have landed or not at all, and is killed, or both are, and opened again.
   */
  export type AfternoonsInTwoTabs = Table<
    typeof badAfternoons,
    [
      [args: [{ first: 740_657; isInTwoTabs: true }], expected: []],
      [args: [{ first: 741_389; isInTwoTabs: true }], expected: []],
    ]
  >;

  /**
   * A DOCUMENT THAT BEGINS HERE HAS THE CHARACTERS OF THE VERSION IT IS NAMED FOR,
   * and never those of a write of this page's own that waits: everybody else makes
   * the version's, under the same names. So the file is shown from before that
   * write until the server has it, and then everybody has it, once. If something
   * that was typed in the file is a version of it before that, it is refused and in
   * its author's history, as with a closed file.
   */
  export type OpenedOnAWaitingWrite = Table<
    typeof openOnAWaitingWrite,
    [
      [args: [{}], expected: Written],
      [args: [{ isBusy: true }], expected: Written],
      [args: [{ classmate: "looks" }], expected: Written],
      [args: [{ isBusy: true; classmate: "looks" }], expected: Written],
      [args: [{ isBusy: true; types: true }], expected: { opened: "before"; file: "1,ada 9,mine score,name"; isEverywhere: true; isInHistory: true }],
      [args: [{ classmate: "types" }], expected: { opened: "before"; file: "1,ada 9,hedy score,name"; isEverywhere: true; isInHistory: true }],
    ]
  >;
  type Written = { opened: "before"; file: "7,grace 8,lin score,name"; isEverywhere: true; isInHistory: false };

  /** Whoever opens a file that others began to type in since the page was loaded types in their document, not in one of their own. */
  export type OpenedAfterOthersBegan = Table<
    typeof openAfterOthersBegan,
    [
      [args: [{}], expected: { isNamed: true; told: 0; file: "a\ntheirs\nmine\n"; page: "a\ntheirs\nmine\n"; history: [] }],
      [args: [{ isOffline: true }], expected: { isNamed: true; told: 0; file: "a\ntheirs\nmine\n"; page: "a\ntheirs\nmine\n"; history: [] }],
    ]
  >;

  /** In a browser that keeps nothing on its disk, a file closed and opened again while its last save waits has each line once, that save's too. */
  export type ReopenedWithNoDisk = Expect<Invoke<typeof reopenWithNoDisk, []>, "=", { file: "a and on typed"; isEverywhere: true }>;

  /**
   * Reopening a file while its last room is still flushing gets a FRESH room,
   * never the one being put down -- and the close, when its flush ends,
   * leaves that fresh room registered. Removing it would leave an editor
   * bound to a room nothing tells about changes.
   */
  export type ReopenWhileClosing = Expect<
    Invoke<typeof reopenWhileClosing, []>,
    "=",
    { fresh: true; registered: true }
  >;

  /**
   * A document is asked for until it is there, and then its room joined, once.
   * A file closed during the outage is not asked for again.
   */
  export type OpenedThroughAnOutage = Expect<
    Invoke<typeof openThroughAnOutage, []>,
    "=",
    { opened: "a\nb\n"; closedMeanwhile: false; joined: 1 }
  >;

  /** A file closed while its room is opening leaves nothing connected behind it. */
  export type ClosedWhileOpening = Table<
    typeof closeWhileOpening,
    [
      [args: [{ everything: false }], expected: { isShown: false; stillJoined: 0 }],
      [args: [{ everything: true }], expected: { isShown: false; stillJoined: 0 }],
    ]
  >;

  /**
   * What was typed in a file and not saved when it was closed is in it once
   * there is a connection, however long that takes, though nobody opens it
   * again, and beside what was written meanwhile. It is saved once, as what was
   * left when the file was closed.
   */
  export type ClosedWithSomethingUnsaved = Table<
    typeof closeWithSomethingUnsaved,
    [
      [args: [{ minutes: 0 }], expected: { file: "a typed written"; madeFor: ["leaving"]; stillJoined: 0 }],
      [args: [{ minutes: 1 }], expected: { file: "a typed written"; madeFor: ["leaving"]; stillJoined: 0 }],
      [args: [{ minutes: 10 }], expected: { file: "a typed written"; madeFor: ["leaving"]; stillJoined: 0 }],
    ]
  >;

  /** A room opens while the server is answering no save, and the service is away; what it owes the file goes on being tried. */
  export type OpenedWhileSavesFail = Expect<
    Invoke<typeof openWhileSavesFail, []>,
    "=",
    { isOpen: true; file: "typed\na\n"; page: "typed\na\n" }
  >;

  /**
   * Putting the rooms away saves and flushes EVERY one, whatever any one does,
   * and a room that fails does not make the teardown fail.
   */
  export type OneBrokenFlush = Expect<
    Invoke<typeof disposeWithOneBrokenFlush, []>,
    "=",
    { outcome: "resolved"; file: "a\ntyped\n"; roomCount: 0 }
  >;

  /**
   * What the document says and nobody saved is in the file, and on the screen of
   * whoever opens it: typing that reached the service. A text somebody took out
   * is that too, all of it even. A document that says what the file says makes
   * no version.
   */
  export type OpenWhatNobodySaved = Table<
    typeof openARoom,
    [
      [args: [{ file: "a\n" }], expected: { page: "a\n"; file: "a\n"; document: "a\n"; versions: 1 }],
      [args: [{ file: "a\n"; typed: "b\n" }], expected: { page: "a\nb\n"; file: "a\nb\n"; document: "a\nb\n"; versions: 2 }],
      [args: [{ file: "a\n"; takenOut: true }], expected: { page: ""; file: ""; document: ""; versions: 2 }],
      /** One that the service has only just begun with again is not a file somebody emptied. */
      [args: [{ file: "a\n"; isKilled: true }], expected: { page: "a\n"; file: "a\n"; document: "a\n"; versions: 1 }],
      [args: [{ file: ""; isKilled: true }], expected: { page: ""; file: ""; document: ""; versions: 1 }],
    ]
  >;

  /** A program writes the file just as it is opened: its write is on every screen, and so is what nobody had saved. */
  export type OpenBesideAProgram = Table<
    typeof openBesideAProgram,
    [
      [args: [{}], expected: { file: "a\nwritten\n"; document: "a\nwritten\n"; page: "a\nwritten\n" }],
      [args: [{ typed: "b\n" }], expected: { file: "b\na\nwritten\n"; document: "b\na\nwritten\n"; page: "b\na\nwritten\n" }],
    ]
  >;

  /**
   * THE BACKEND HAS THE FILE NO MORE, since a backup from before it was made was
   * put back. Whoever has it open makes it again, and all of them make one.
   * Their tabs stay open. What isn't in it is in its author's history.
   */
  export type LostFile = Table<
    typeof loseTheFile,
    [
      [args: [{}], expected: { files: ["g", "f"]; file: "a\ntyped\non\n"; isEverywhere: true; onlyInHistory: 0; told: 0; wentAway: 0; unsaved: false }],
      [args: [{ isApart: true }], expected: { files: ["g", "f"]; file: "a\ntyped\none's\non\n"; isEverywhere: true; onlyInHistory: 1; told: 1; wentAway: 0; unsaved: false }],
      [args: [{ isEmpty: true }], expected: { files: ["g", "f"]; file: "on\n"; isEverywhere: true; onlyInHistory: 0; told: 0; wentAway: 0; unsaved: false }],
    ]
  >;

  /** Lines typed with no connection, on a page that died of it, are said once at the next visit. */
  export type OpenAfterTypingOffline = Expect<
    Invoke<typeof openAfterTypingOffline, []>,
    "=",
    { file: "written\na\ntyped offline\n"; document: "written\na\ntyped offline\n"; page: "written\na\ntyped offline\n" }
  >;
}
