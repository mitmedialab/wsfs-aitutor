/**
 * Every room one workspace is holding (`Rooms`): opened, found, put down,
 * and told what the workspace's stream says about their files. One room is
 * `Room`, in `room.svelte.ts`.
 */
import type { Change, contract, Workspace } from "../wsfs";
import { Room } from "./room.svelte";
import type { Enter, Host, Persist } from "./room-types";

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
   * server fills a room nobody has filled yet; then the provider syncs.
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
    room.base = await this.host.settle(entry);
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
    await room.catchUp();
    room.ready = true;
    room.openStage = "storing what nobody stored";
    await room.storeWhatNobodyStored();
    room.openStage = "open";
    return room;
  }

  /**
   * Put this file's room down: flush it, destroy it, and then take it out
   * of the register -- if it is still the one registered.
   *
   * Shutting a tab and opening the same file again inside the flush is
   * ordinary. The reopen builds a fresh room, because the closing one is
   * marked `isClosing`, and the close leaves that fresh room registered. See
   * `Rooms.ReopenWhileClosing`.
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
      [...this.byEntry.values()].map((room) => room.dispose()),
    );
    this.byEntry.clear();
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. The service, host and disk they talk to
// answer in memory: see `room.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { disposeWithOneBrokenFlush, reopenWhileClosing } from "./room.harness";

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
   * Putting the rooms away flushes EVERY one, whatever any one does: a room
   * whose copy cannot be flushed does not take the others' unsaved work with
   * it, and does not make the teardown fail.
   */
  export type OneBrokenFlush = Expect<
    Invoke<typeof disposeWithOneBrokenFlush, []>,
    "=",
    { outcome: "resolved"; flushedEntries: ["E-2"]; roomCount: 0; gone: true }
  >;
}
