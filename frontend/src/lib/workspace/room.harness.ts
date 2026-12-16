/**
 * What `room.svelte.ts`'s tests call: a register of rooms over a workspace,
 * a collaboration service and a host that all answer in memory, and a disk
 * whose flush a test can hold open. Nothing is sent anywhere. Imported by
 * `room.svelte.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import type { Workspace } from "../wsfs";
import { Room, Rooms, carryIn, type Enter, type Host, type Persist, type Provider } from "./room.svelte";

/** A provider that has the document already, or never will. */
const provider = (synced: boolean): Provider => ({
  synced,
  once: () => {},
  watch: () => () => {},
  ahead: () => false,
  handedOver: async () => {},
  destroy: () => {},
});

type Made = {
  rooms: Rooms;
  /** How many times a room joined the collaboration service. */
  entered: () => number;
  /** How many times a room read the file at a version. */
  reads: () => number;
};

/**
 * A register of rooms. `stop` is what putting a room's copy down does;
 * `synced` says whether each provider handed out, in turn, has the document.
 */
const made = ({
  stop = async () => {},
  synced = [true],
}: {
  stop?: (entry: string) => Promise<void>;
  synced?: boolean[];
} = {}): Made => {
  let entered = 0;
  let reads = 0;
  const workspace = {
    watch: () => () => {},
    entries: () => new Map(),
    index: () => ({ paths: () => [], at: () => undefined }),
    at: async () => {
      reads += 1;
      return { kind: "text", text: "" };
    },
  } as unknown as Workspace;
  const enter: Enter = () => {
    entered += 1;
    return { provider: provider(synced[entered - 1] ?? true), leave: () => {} };
  };
  const host: Host = {
    settle: async () => "V-1",
    stored: async () => {},
    handOver: async () => {},
  };
  const persist: Persist = (entry) => ({ loaded: Promise.resolve(), stop: () => stop(entry) });
  const rooms = new Rooms(workspace, enter, host, persist);
  return { rooms, entered: () => entered, reads: () => reads };
};

/**
 * A file's tab is shut and the same file opened again while the first room
 * is still flushing to disk -- then the flush finishes.
 */
export const reopenedWhileClosing = async () => {
  let flushed!: () => void;
  const flushing = new Promise<void>((done) => (flushed = done));
  const { rooms } = made({ stop: () => flushing });
  const first = await rooms.open("E-1");
  const closing = rooms.close("E-1");
  const second = await rooms.open("E-1");
  flushed();
  await closing;
  return {
    fresh: second !== first,
    registered: rooms.get("E-1") === second,
    speaksFor: rooms.speaksFor("E-1"),
  };
};

/** Two rooms put away together, one of whose copies cannot be flushed. */
export const disposedWithOneBrokenFlush = async () => {
  const flushed: string[] = [];
  const { rooms } = made({
    stop: async (entry) => {
      if (entry === "E-1") throw new Error("store already closing");
      flushed.push(entry);
    },
  });
  await rooms.open("E-1");
  await rooms.open("E-2");
  const settled = await rooms.dispose().then(
    () => "resolved",
    () => "rejected",
  );
  return { settled, flushed, held: rooms.held.size, gone: rooms.gone };
};

/** Two callers attach one room at once: how many times it joined the service. */
export const attachedTwiceAtOnce = async () => {
  const { rooms, entered } = made();
  const room = new Room("E-1", rooms);
  await Promise.all([room.attach(), room.attach()]);
  return { entered: entered(), attached: room.attached };
};

/**
 * The first provider never receives the document, so the first attach gives
 * up after 30s; then somebody attaches again.
 */
export const attachedAgainAfterGivingUp = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { rooms, entered } = made({ synced: [false, true] });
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
  return { first: await first, second, entered: entered(), attached: room.attached };
};

/**
 * A room that is not attached hears that its file was written: what it read,
 * and whether it may write the file back, before and after it attaches and
 * catches up.
 */
export const heardWhileDetached = async () => {
  const { rooms, reads } = made();
  const room = new Room("E-1", rooms);
  room.heard("T-2");
  await Promise.resolve();
  const readThen = reads();
  await room.attach();
  const speaksOnAttaching = room.speaks;
  await room.catchUp();
  return { readThen, speaksOnAttaching, speaksAfterCatchingUp: room.speaks };
};

/**
 * What a room that says `holds` says once typing done in an editor that
 * opened on `opened`, before it was bound, is carried into it.
 */
export const carriedIn = (opened: string, typed: string, holds: string) => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, holds);
  carryIn(text, opened, typed);
  return text.toString();
};
