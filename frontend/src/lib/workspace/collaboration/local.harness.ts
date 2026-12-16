/** What `local.ts`'s tests call. Imported by it as a type only. */
import { vi } from "vitest";
import * as Y from "yjs";

import { provide, type Rooms } from "./local";

const FAST = { every: 5, slowest: 20 };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const text = (doc: Y.Doc) => doc.getText("content").toString();
const later = () => new Promise((done) => setTimeout(done, 1));

/** The backend's rooms, as a Y.Doc each: what `routes/collaboration.py` does. */
const server = (failures = 0) => {
  const room = new Y.Doc();
  const rooms: Rooms = {
    read: async (_room, since) => {
      await later();
      return {
        update: b64(Y.encodeStateAsUpdate(room, since ? unb64(since) : undefined)),
        state: b64(Y.encodeStateVector(room)),
      };
    },
    send: async (_room, update) => {
      await later();
      if (failures-- > 0) throw new Error("offline");
      Y.applyUpdate(room, unb64(update));
    },
  };
  return { room, rooms };
};

const synced = (provider: ReturnType<typeof provide>) =>
  new Promise<void>((done) => provider.once("synced", done));

const until = async (condition: () => boolean) => {
  for (let tries = 0; tries < 400 && !condition(); tries++) await later();
};

export const twoTabsConverge = async () => {
  const { room, rooms } = server();
  room.getText("content").insert(0, "print(1)\n");

  const mine = new Y.Doc();
  const one = provide(rooms, "r", mine, FAST);
  await synced(one);
  const opened = text(mine);

  mine.getText("content").insert(text(mine).length, "print(2)\n");
  const aheadWhileSending = one.ahead();
  await one.handedOver();
  const settled = one.ahead();

  const theirs = new Y.Doc();
  const two = provide(rooms, "r", theirs, FAST);
  await synced(two);
  one.destroy();
  two.destroy();
  return { opened, aheadWhileSending, settled, other: text(theirs) };
};

export const entersCarryingWhatTheRoomLacks = async () => {
  const { room, rooms } = server();
  const mine = new Y.Doc();
  mine.getText("content").insert(0, "typed offline\n");

  const first = provide(rooms, "r", mine, FAST);
  await synced(first);
  const aheadOnceSynced = first.ahead();
  await first.handedOver();
  first.destroy();

  const again = provide(rooms, "r", mine, FAST);
  await synced(again);
  await again.handedOver();
  again.destroy();
  return { aheadOnceSynced, room: text(room), twice: text(room) !== "typed offline\n" };
};

export const hearsTheServer = async () => {
  const { room, rooms } = server();
  room.getText("content").insert(0, "x = 1\n");
  const mine = new Y.Doc();
  const provider = provide(rooms, "r", mine, FAST);
  await synced(provider);

  room.getText("content").insert(0, "# hint\n");
  await until(() => text(mine) !== "x = 1\n");
  provider.destroy();
  return text(mine);
};

export const keepsWhatItCouldNotSend = async () => {
  const { room, rooms } = server(1);
  const mine = new Y.Doc();
  const provider = provide(rooms, "r", mine, FAST);
  await synced(provider);

  mine.getText("content").insert(0, "kept\n");
  await later();
  await later();
  const aheadAfterFailure = provider.ahead();
  await provider.handedOver();
  provider.destroy();
  return { aheadAfterFailure, landed: text(room) };
};

/** Polling far too slowly to help: whatever a tab has heard by the time it
 *  stores came from handing over, not from the poll. */
const SLOW = { every: 60_000, slowest: 60_000 };

export const storesWhatTheRoomHolds = async () => {
  const { room, rooms } = server();
  room.getText("content").insert(0, "x = 41\n");
  const a = new Y.Doc();
  const b = new Y.Doc();
  const fromA = provide(rooms, "r", a, SLOW);
  const fromB = provide(rooms, "r", b, SLOW);
  await Promise.all([synced(fromA), synced(fromB)]);

  b.getText("content").insert(text(b).length, "y = x  # from B\n");
  await fromB.handedOver();
  a.getText("content").insert(0, "# from A\n");
  await fromA.handedOver();
  const stored = text(a);

  fromA.destroy();
  fromB.destroy();
  return { stored, room: text(room) };
};

/** Two tabs typing: each hears the other a round trip after its own send,
 *  not a poll later -- so the one that types last, and stores last, holds
 *  both. Nothing here waits on handing over. */
export const hearsRightAfterSending = async () => {
  const { room, rooms } = server();
  room.getText("content").insert(0, "x = 41\n");
  const a = new Y.Doc();
  const b = new Y.Doc();
  const fromA = provide(rooms, "r", a, SLOW);
  const fromB = provide(rooms, "r", b, SLOW);
  await Promise.all([synced(fromA), synced(fromB)]);

  b.getText("content").insert(text(b).length, "y = x  # from B\n");
  await until(() => text(room).includes("from B"));
  a.getText("content").insert(0, "# from A\n");
  await until(() => text(a).includes("from B"));
  const heard = text(a);

  fromA.destroy();
  fromB.destroy();
  return heard;
};

/** Typing fast, on a fake clock: every send reads, but a read already on its
 *  way is followed rather than joined, so afterwards there is one poll a
 *  second, not one per collision. */
export const pollsOnce = async () => {
  vi.useFakeTimers();
  try {
    const { room, rooms } = server();
    let reads = 0;
    const counted: Rooms = { ...rooms, read: (r, since) => ((reads += 1), rooms.read(r, since)) };
    const mine = new Y.Doc();
    const provider = provide(counted, "r", mine, { every: 1_000, slowest: 1_000 });
    await vi.advanceTimersByTimeAsync(10);
    for (let n = 0; n < 20; n++) {
      mine.getText("content").insert(0, "x");
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(50);
    const before = reads;
    await vi.advanceTimersByTimeAsync(9_500);
    const polled = reads - before;
    provider.destroy();
    return { polled, typed: text(room).length };
  } finally {
    vi.useRealTimers();
  }
};
