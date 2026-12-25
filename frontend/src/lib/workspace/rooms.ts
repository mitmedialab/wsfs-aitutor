/**
 * Every room one workspace is holding (`Rooms`): opened, found, put down,
 * and told what the workspace's stream says about their files. One room is
 * `Room`, in `room.svelte.ts`.
 */
import type { Change, contract, Workspace } from "../wsfs";
import { jitter } from "../wsfs/loop";
import { Room } from "./room.svelte";
import type { Enter, Host, Persist } from "./room-types";
import { storeWhatRoomsHold, type UnsentStore } from "./unsent-rooms";

/**
 * How long to leave between tries at opening a room, doubling from the first
 * to the last. A person is looking at the file and typing in it, so not for
 * long, even though every open file on every page tries at this pace while
 * the collaboration service is away.
 */
const REOPEN = { minMs: 1_000, maxMs: 15_000 };

/** How long a page goes on trying to store what a closed file's room held, in ms: a day away from a network. */
const SEEN_TO_FOR_MS = 24 * 60 * 60 * 1000;

/**
 * Every room one workspace is holding, and the stream that feeds them.
 *
 * ONE subscription for all of them rather than one each: the stream is a fact
 * about the workspace, and a room that subscribed for itself would have to be
 * open before it could hear anything.
 */
export class Rooms {
  readonly byEntry = new Map<string, Room>();

  /**
   * Whether this registry has been put away.
   *
   * Opening a room is several round trips, and a workspace can be torn down
   * in the middle of one -- a tab closing, a panel unmounting, a test ending.
   * The open then fails, correctly, and it is NOT a fault: there is nobody
   * left to show the document to. Anything reporting a failed open asks this
   * first, so a normal teardown stops looking like an error.
   */
  #gone = false;
  get gone(): boolean {
    return this.#gone;
  }

  /**
   * Whether a document here speaks for this entry -- what `connect` asks
   * before letting anything write the file's text around it.
   *
   * A room that is detached or replaced still counts. Its text is in a CRDT
   * either way, and that is the whole reason the second route is closed.
   */
  speaksFor = (entry: string): boolean => this.byEntry.has(entry);

  #unwatch: () => void;

  constructor(
    readonly workspace: Workspace,
    readonly enter: Enter,
    readonly host: Host,
    readonly persist: Persist,
    /** This person may only read the workspace, so nothing here is ever stored for them. */
    readonly readonly = false,
  ) {
    this.#unwatch = workspace.watch((changes) => {
      for (const change of changes) this.#tell(change);
    });
  }

  /**
   * What one change means to the room holding that entry, if one is.
   *
   * A create counts, and not only a write: a client shows a file the moment
   * it is asked for and opens its room straight away, so a room can exist
   * before the server has heard of its entry -- and the host cannot fill a
   * room from a file it does not have yet.
   */
  #tell(change: Change) {
    const room = this.byEntry.get(change.entry);
    if (room === undefined) return;
    if (change.kind === "appearance") return void room.catchUp();
    if (change.kind === "removal") return void room.standDown(change.by, null);
    if (change.kind === "write") room.hear(change.by);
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

  /** The room open for this entry, if one is -- including one being put down. */
  get(entry: string): Room | undefined {
    return this.byEntry.get(entry);
  }

  /**
   * Open a file's room and make it trustworthy before anything is shown.
   *
   * RECALLED, THEN SETTLED, THEN ATTACHED, and each waits for the last. What
   * this machine was holding comes back first, so a document that was ahead
   * when the tab closed is ahead again rather than looking empty; then the
   * server is given that, and fills a room nobody has filled yet; then the
   * provider syncs.
   *
   * There are TWO loads to wait for now, not one, and "the document is empty"
   * is only a fact after both.
   *
   * SETTLED BEFORE ATTACHED, ALWAYS. The server fills a room nobody has filled yet, so
   * that by the time a provider syncs, an empty document means an empty file
   * rather than one that has not arrived. Clients used to decide this among
   * themselves, which they cannot: a document that has not synced looks
   * exactly like an empty one, so both of two arrivals believe the file is
   * theirs to write, and the file ends up saying everything twice.
   */
  async open(entry: string): Promise<Room> {
    const already = this.byEntry.get(entry);
    /** Never one that is being put down -- see `Room.isClosing`. */
    const room =
      already !== undefined && !already.isClosing ? already : new Room(entry, this);
    this.byEntry.set(entry, room);
    room.openStage = "recalling";
    await room.recall();
    room.openStage = "settling";
    await room.handOverWhatWasKept();
    room.base = await this.host.open(entry);
    room.openStage = "attaching";
    await room.attach();
    /**
     * Catching up on whatever arrived while it was opening.
     *
     * A room hears the workspace's stream from the moment it exists, and a
     * write that lands before it is attached is recorded as missed and acted
     * on later -- deliberately, because a room reaching nobody must not
     * repair itself. Opening is exactly that window, and nothing else closes
     * it: without this the room stays behind for ever, refuses to write the
     * file back, and every save quietly becomes a draft.
     */
    room.openStage = "catching up";
    const isWhole = await room.joinTheWhole();
    room.ready = true;
    /**
     * Not waited for: the document is whole, and showing it does not depend on
     * the file having it too. Waited for, a server turning saves away kept
     * the room from opening, and whoever reloaded meanwhile was shown the
     * file without the lines only the room had.
     */
    if (isWhole) void room.storeWhatNobodyStored().catch(() => undefined);
    else room.checkOnceQuiet();
    room.openStage = "open";
    return room;
  }

  /**
   * Open a file's room, however long that takes: until it opens, or `isWanted`
   * says nobody is waiting for it, or the registry has gone.
   *
   * TRIED AGAIN FOR AS LONG AS THE FILE IS OPEN. A room was asked for once. One
   * collaboration service restarting for longer than an attach waits (30s),
   * or one failed request, and that file was typed into for the rest of the
   * day with nothing it held reaching the room or the file, though the
   * service had been back for all of it.
   */
  async openWhenItCan(entry: string, isWanted: () => boolean): Promise<Room | undefined> {
    const isDone = () => this.#gone || !isWanted();
    for (let wait = REOPEN.minMs; ; wait = Math.min(wait * 2, REOPEN.maxMs)) {
      try {
        const room = await this.open(entry);
        return isDone() ? undefined : room;
      } catch (reason) {
        // Quiet once the file is closed or the workspace put away: the open was
        // interrupted, and there is nobody left to show the document to.
        if (isDone()) return undefined;
        console.warn(`room ${entry} did not open; trying again`, reason);
      }
      await new Promise((resolve) => setTimeout(resolve, jitter(wait)));
      if (isDone()) return undefined;
    }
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
   * What it held only as a draft is seen to after, once there is a connection,
   * and so is a last save that waits for one, or was refused for what others
   * stored meanwhile, with nobody here to store again. Opening another file in
   * its place closes a file too, so this is all it takes to leave one short.
   * See `Rooms.ClosedWhileBehind`.
   */
  async close(entry: string): Promise<void> {
    const room = this.byEntry.get(entry);
    if (room === undefined) return;
    const { heldDraft: draft, lastSave: save } = room;
    await room.dispose();
    /**
     * ONLY IF IT IS STILL THIS ROOM.
     *
     * Closing flushes what the room was holding, which takes as long as a
     * write to storage takes, and shutting a tab and opening the same file
     * again is something a person does inside that. Deleting whatever was
     * registered by THEN deleted the room the reopen had just made: the file
     * ended up with a live room and an editor bound to it that the register
     * did not know about, so nothing told it when the file changed, the next
     * close found nothing to close and never flushed it, and -- worst --
     * writing text around the document stopped being refused, which is the
     * one rule that keeps the editor's buffer from being saved over the file.
     *
     * Removed after the flush rather than before it for that last reason: for
     * as long as anything here is holding this file, text must not go round
     * it.
     */
    if (this.byEntry.get(entry) === room) this.byEntry.delete(entry);
    if (draft !== undefined) void this.#seeTo({ entry, transaction: draft });
    else if (save !== undefined)
      void save.hasLanded.then((hasLanded) => {
        if (!hasLanded) return this.#seeTo({ entry, transaction: save.transaction });
      });
  }

  /** Registers of their own, each seeing to one file that was closed before it had what was typed. */
  readonly #seeingTo = new Set<Rooms>();

  /** In a register of its own, because the file may be opened here again meanwhile, and closed. */
  async #seeTo(store: UnsentStore): Promise<void> {
    if (this.#gone) return;
    const apart = new Rooms(this.workspace, this.enter, this.host, this.persist, this.readonly);
    this.#seeingTo.add(apart);
    await storeWhatRoomsHold([store], apart, { opensWithinMs: SEEN_TO_FOR_MS });
    this.#seeingTo.delete(apart);
  }

  /**
   * Put every room down and stop hearing the workspace. Resolves once every
   * room has been flushed or failed to be; never rejects. See
   * `Rooms.OneBrokenFlush`.
   */
  async dispose(): Promise<void> {
    this.#gone = true;
    this.#unwatch();
    /**
     * ALL of them, whatever any one of them does.
     *
     * Each room's last act is to flush what it is holding, and `Promise.all`
     * would abandon every flush after the first rejection -- so one room with
     * a store that had already gone would take the others' unsaved work with
     * it. Settled rather than all: put every one down, then carry on.
     */
    await Promise.allSettled(
      [...this.byEntry.values(), ...this.#seeingTo].map((one) => one.dispose()),
    );
    this.byEntry.clear();
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. The service, host and disk they talk to
// answer in memory: see `room.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  closeWhileBehind,
  closeWhileOpening,
  disposeWithOneBrokenFlush,
  openARoom,
  openAfterTypingOffline,
  openThroughAnOutage,
  openWhileSavesGoUnanswered,
  reopenWhileClosing,
} from "./room.harness";

declare namespace Rooms {
  /**
   * Reopening a file while its last room is still flushing gets a FRESH room,
   * never the one being put down -- and the close, when its flush ends,
   * leaves that fresh room registered. Removing it would leave an editor
   * bound to a room nothing tells about changes, and text free to be written
   * around it.
   */
  export type ReopenWhileClosing = Expect<
    Invoke<typeof reopenWhileClosing, []>,
    "=",
    { fresh: true; registered: true; speaksFor: true }
  >;

  /**
   * A room is asked for until it opens: here the host cannot settle it at
   * first, and then the service takes the connection and never sends the
   * document. The provider that failed is put down before another is made, or each try would
   * leave one more connected behind it. Nobody waiting is nobody asking: a file
   * closed during the outage is not asked for again.
   */
  export type OpenedThroughAnOutage = Expect<
    Invoke<typeof openThroughAnOutage, []>,
    "=",
    {
      opened: { ready: true; settles: 4; joined: 2; left: 1 };
      closedMeanwhile: { opened: false; settles: 1 };
    }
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
   * What was typed in a file, and kept only as a draft when the file was
   * closed, is in the file once the connection is back, however long that
   * takes, though nobody opens it again. Not once the workspace is closed:
   * the next visit sees to it (`handOverUnsent`).
   *
   * A save that was waiting is refused if others stored meanwhile, and the file
   * is made whole in the same way. So also one refused as the file is closed.
   * One that lands is an ordinary close, and the room isn't joined again for it.
   */
  export type ClosedWhileBehind = Table<
    typeof closeWhileBehind,
    [
      [args: [{ minutes: 1 }], expected: { isDraft: true; before: "a\n"; after: "a\ntyped\n"; joins: 2; stillJoined: 0 }],
      [args: [{ minutes: 90 }], expected: { isDraft: true; before: "a\n"; after: "a\ntyped\n"; joins: 2; stillJoined: 0 }],
      [args: [{ minutes: 1; putAway: true }], expected: { isDraft: true; before: "a\n"; after: "a\n"; joins: 1; stillJoined: 0 }],
      [args: [{ isSave: true; minutes: 1 }], expected: { isDraft: false; before: "theirs\na\n"; after: "theirs\na\ntyped\n"; joins: 2; stillJoined: 0 }],
      [args: [{ isSave: true; minutes: 90 }], expected: { isDraft: false; before: "theirs\na\n"; after: "theirs\na\ntyped\n"; joins: 2; stillJoined: 0 }],
      [args: [{ isSave: true; isOnline: true; minutes: 1 }], expected: { isDraft: false; before: "theirs\na\ntyped\n"; after: "theirs\na\ntyped\n"; joins: 2; stillJoined: 0 }],
      [args: [{ isSave: true; isOnline: true; isAlone: true; minutes: 1 }], expected: { isDraft: false; before: "a\ntyped\n"; after: "a\ntyped\n"; joins: 1; stillJoined: 0 }],
    ]
  >;

  /** A room opens while the server is answering no save; the save it owes the file goes on being tried. */
  export type OpenedWhileSavesFail = Expect<
    Invoke<typeof openWhileSavesGoUnanswered, []>,
    "=",
    { opened: true; saves: 1 }
  >;

  /**
   * Putting the rooms away flushes EVERY one, whatever any one does: a room
   * whose copy cannot be flushed does not take the others' unsaved work with
   * it, and does not make the teardown fail.
   */
  export type OneBrokenFlush = Expect<
    Invoke<typeof disposeWithOneBrokenFlush, []>,
    "=",
    { outcome: "resolved"; flushedEntries: ["E-2"]; roomCount: 0; gone: true }
  >;

  /**
   * Opening a file stores what the room holds and the file does not: typing
   * that reached the room, and nobody stored. A text somebody took out is
   * that too, all of it even. A room that says what the file says stores
   * nothing.
   */
  export type OpenWhatNobodyStored = Table<
    typeof openARoom,
    [
      [args: [{ file: "a\n"; room: "a\n" }], expected: { text: "a\n"; stored: []; joins: 1 }],
      [args: [{ file: "a\n"; room: "a\nb\n" }], expected: { text: "a\nb\n"; stored: ["a\nb\n"]; joins: 1 }],
      [args: [{ file: "a\n"; room: "" }], expected: { text: ""; stored: [""]; joins: 1 }],
    ]
  >;

  /**
   * A program writes the file just as it is opened: the room has the write
   * and this document does not yet. It joins again rather than store its own
   * text, now the older one, over the program's -- and work nobody stored is
   * then stored with the program's in it.
   */
  export type OpenBesideAProgram = Table<
    typeof openARoom,
    [
      [args: [{ file: "a\n"; room: "a\n"; written: "p\n" }], expected: { text: "a\np\n"; stored: []; joins: 2 }],
      [args: [{ file: "a\n"; room: "b\na\n"; written: "p\n" }], expected: { text: "b\na\np\n"; stored: ["b\na\np\n"]; joins: 2 }],
    ]
  >;

  /**
   * A room the service lost is not a blank file. Joined again once the host
   * has filled it; and if it stays empty, not opened, and never stored.
   */
  export type OpenALostRoom = Table<
    typeof openARoom,
    [
      [args: [{ file: "a\n"; room: null; filled: true }], expected: { text: "a\n"; stored: []; joins: 2 }],
      [args: [{ file: "a\n"; room: null }], expected: { failed: "the room came back empty"; stored: []; joins: 3 }],
      [args: [{ file: ""; room: null }], expected: { text: ""; stored: []; joins: 1 }],
    ]
  >;

  /**
   * Lines typed with no connection, in a tab then closed: the next visit's
   * saves have them in the file before its room is opened. The room says them
   * once, whether the host brings the room to the file's text or not, and a
   * host that will not be given this machine's copy still opens the file.
   */
  export type OpenAfterTypingOffline = Table<
    typeof openAfterTypingOffline,
    [
      [args: [{}], expected: { text: "a\ntyped offline\n"; given: ["a\ntyped offline\n"] }],
      [args: [{ readonly: true }], expected: { text: "a\n"; given: [] }],
      [args: [{ refused: true }], expected: { text: "a\ntyped offline\n"; given: [] }],
    ]
  >;
}
