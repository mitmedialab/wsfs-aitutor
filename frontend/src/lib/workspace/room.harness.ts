/**
 * What `room.svelte.ts`'s and `rooms.ts`'s tests call: a register of rooms
 * over a workspace, a collaboration service and a host that all answer in
 * memory, and a disk whose flush a test can hold open. Nothing is sent
 * anywhere. Imported by both as a type only.
 */
import { onTestFinished, vi } from "vitest";
import type { Workspace } from "../wsfs";
import { Room, type Enter, type Host, type Persist, type Provider } from "./room.svelte";
import { Rooms } from "./rooms";

/** A provider that has the document already, or never will. */
const provider = (synced: boolean): Provider => ({
  synced,
  once: () => {},
  watch: () => () => {},
  ahead: () => false,
  waitForHandOver: async () => {},
  destroy: () => {},
});

type TestRooms = {
  rooms: Rooms;
  /** How many times a room joined the collaboration service. */
  enters: () => number;
  /** How many times a room read the file at a version. */
  reads: () => number;
};

/**
 * A register of rooms. `stop` is what putting a room's copy down does;
 * `synced` says whether each provider handed out, in turn, has the document.
 */
const createRooms = ({
  stop = async () => {},
  synced = [true],
  answered = async () => {},
  settled = () => {},
}: {
  stop?: (entry: string) => Promise<void>;
  synced?: boolean[];
  /** `Workspace.answered`: when the server has answered a transaction. */
  answered?: (transaction: string) => Promise<void>;
  /** Told each time a room asks the host to settle it. */
  settled?: () => void;
} = {}): TestRooms => {
  let enterCount = 0;
  let reads = 0;
  const workspace = {
    watch: () => () => {},
    entries: () => new Map(),
    index: () => ({ paths: () => [], at: () => undefined }),
    at: async () => {
      reads += 1;
      return { kind: "text", text: "" };
    },
    answered,
  } as unknown as Workspace;
  const enter: Enter = () => {
    enterCount += 1;
    return { provider: provider(synced[enterCount - 1] ?? true), leave: () => {} };
  };
  const host: Host = {
    settle: async () => {
      settled();
      return "V-1";
    },
    markStored: async () => {},
    handOver: async () => {},
  };
  const persist: Persist = (entry) => ({ whenLoaded: Promise.resolve(), stop: () => stop(entry) });
  const rooms = new Rooms(workspace, enter, host, persist);
  return { rooms, enters: () => enterCount, reads: () => reads };
};

/**
 * A file's tab is shut and the same file opened again while the first room
 * is still flushing to disk -- then the flush finishes.
 */
export const reopenWhileClosing = async () => {
  let finishFlush!: () => void;
  const pendingFlush = new Promise<void>((resolve) => (finishFlush = resolve));
  const { rooms } = createRooms({ stop: () => pendingFlush });
  const first = await rooms.open("E-1");
  const pendingClose = rooms.close("E-1");
  const second = await rooms.open("E-1");
  finishFlush();
  await pendingClose;
  return {
    fresh: second !== first,
    registered: rooms.get("E-1") === second,
    speaksFor: rooms.speaksFor("E-1"),
  };
};

/** Two rooms put away together, one of whose copies cannot be flushed. */
export const disposeWithOneBrokenFlush = async () => {
  const flushedEntries: string[] = [];
  const { rooms } = createRooms({
    stop: async (entry) => {
      if (entry === "E-1") throw new Error("store already closing");
      flushedEntries.push(entry);
    },
  });
  await rooms.open("E-1");
  await rooms.open("E-2");
  const outcome = await rooms.dispose().then(
    () => "resolved",
    () => "rejected",
  );
  return { outcome, flushedEntries, roomCount: rooms.byEntry.size, gone: rooms.gone };
};

/** Two callers attach one room at once: how many times it joined the service. */
export const attachTwiceAtOnce = async () => {
  const { rooms, enters } = createRooms();
  const room = new Room("E-1", rooms);
  await Promise.all([room.attach(), room.attach()]);
  return { enterCount: enters(), attached: room.attached };
};

/**
 * The first provider never receives the document, so the first attach gives
 * up after 30s; then somebody attaches again.
 */
export const attachAgainAfterGivingUp = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { rooms, enters } = createRooms({ synced: [false, true] });
  const room = new Room("E-1", rooms);
  const first = room.attach().then(
    () => "attached",
    (reason: Error) => reason.message,
  );
  await vi.advanceTimersByTimeAsync(30_000);
  const second = await room.attach().then(
    () => "attached",
    (reason: Error) => reason.message,
  );
  return { first: await first, second, enterCount: enters(), attached: room.attached };
};

/**
 * A room that is not attached hears that its file was written: what it read,
 * and whether it may write the file back, before and after it attaches and
 * catches up.
 */
export const hearWhileDetached = async () => {
  const { rooms, reads } = createRooms();
  const room = new Room("E-1", rooms);
  room.hear("T-2");
  await Promise.resolve();
  const readThen = reads();
  await room.attach();
  const speaksOnAttaching = room.speaks;
  await room.catchUp();
  return { readThen, speaksOnAttaching, speaksAfterCatchingUp: room.speaks };
};

/**
 * An attached room hears of a write this tab made outside it -- a restored
 * version -- while the server has not answered it yet. In what order the
 * answer came and the room asked the host to bring it up to date.
 */
export const hearOwnWriteBeforeItsAnswer = async () => {
  let answer!: () => void;
  const answer_ = new Promise<void>((resolve) => (answer = resolve));
  const happened: string[] = [];
  const { rooms } = createRooms({
    answered: (transaction) => (transaction === "T-2" ? answer_ : Promise.resolve()),
    settled: () => void happened.push("settled"),
  });
  const room = new Room("E-1", rooms);
  await room.attach();
  room.hear("T-2");
  // Long enough for the read, and for a room that does not wait to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  happened.push("answered");
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return happened;
};
