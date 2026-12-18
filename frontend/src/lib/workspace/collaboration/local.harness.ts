/** What `local.ts`'s tests call. Imported by it as a type only. */
import { vi } from "vitest";
import * as Y from "yjs";

import { provide, type Lead, type Rooms } from "./local";

const FAST = { every: 5, slowest: 20 };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const text = (doc: Y.Doc) => doc.getText("content").toString();
const later = () => new Promise((resolve) => setTimeout(resolve, 1));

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

const waitForSync = (provider: ReturnType<typeof provide>) =>
  new Promise<void>((resolve) => provider.once("synced", resolve));

const until = async (condition: () => boolean) => {
  for (let tries = 0; tries < 400 && !condition(); tries++) await later();
};

export const twoTabsConverge = async () => {
  const { room, rooms } = server();
  room.getText("content").insert(0, "print(1)\n");

  const mine = new Y.Doc();
  const one = provide(rooms, "r", mine, FAST);
  await waitForSync(one);
  const openedText = text(mine);

  mine.getText("content").insert(text(mine).length, "print(2)\n");
  const aheadWhileSending = one.ahead();
  await one.waitForHandOver();
  const aheadOnceHandedOver = one.ahead();

  const theirs = new Y.Doc();
  const two = provide(rooms, "r", theirs, FAST);
  await waitForSync(two);
  one.destroy();
  two.destroy();
  return { openedText, aheadWhileSending, aheadOnceHandedOver, other: text(theirs) };
};

export const entersCarryingWhatTheRoomLacks = async () => {
  const { room, rooms } = server();
  const mine = new Y.Doc();
  mine.getText("content").insert(0, "typed offline\n");

  const first = provide(rooms, "r", mine, FAST);
  await waitForSync(first);
  const aheadOnceSynced = first.ahead();
  await first.waitForHandOver();
  first.destroy();

  const again = provide(rooms, "r", mine, FAST);
  await waitForSync(again);
  await again.waitForHandOver();
  again.destroy();
  return { aheadOnceSynced, room: text(room), twice: text(room) !== "typed offline\n" };
};

export const hearsTheServer = async () => {
  const { room, rooms } = server();
  room.getText("content").insert(0, "x = 1\n");
  const mine = new Y.Doc();
  const provider = provide(rooms, "r", mine, FAST);
  await waitForSync(provider);

  room.getText("content").insert(0, "# hint\n");
  await until(() => text(mine) !== "x = 1\n");
  provider.destroy();
  return text(mine);
};

export const keepsWhatItCouldNotSend = async () => {
  const { room, rooms } = server(1);
  const mine = new Y.Doc();
  const provider = provide(rooms, "r", mine, FAST);
  await waitForSync(provider);

  mine.getText("content").insert(0, "kept\n");
  await later();
  await later();
  const aheadAfterFailure = provider.ahead();
  await provider.waitForHandOver();
  provider.destroy();
  return { aheadAfterFailure, landedText: text(room) };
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
  await Promise.all([waitForSync(fromA), waitForSync(fromB)]);

  b.getText("content").insert(text(b).length, "y = x  # from B\n");
  await fromB.waitForHandOver();
  a.getText("content").insert(0, "# from A\n");
  await fromA.waitForHandOver();
  const storedText = text(a);

  fromA.destroy();
  fromB.destroy();
  return { storedText, room: text(room) };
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
  await Promise.all([waitForSync(fromA), waitForSync(fromB)]);

  b.getText("content").insert(text(b).length, "y = x  # from B\n");
  await until(() => text(room).includes("from B"));
  a.getText("content").insert(0, "# from A\n");
  await until(() => text(a).includes("from B"));
  const heardText = text(a);

  fromA.destroy();
  fromB.destroy();
  return heardText;
};

/** Typing fast, on a fake clock: every send reads, but a read already on its
 *  way is followed rather than joined, so afterwards there is one poll a
 *  second, not one per collision. */
export const pollsOnce = async () => {
  vi.useFakeTimers();
  try {
    const { room, rooms } = server();
    let reads = 0;
    const countingRooms: Rooms = { ...rooms, read: (r, since) => ((reads += 1), rooms.read(r, since)) };
    const mine = new Y.Doc();
    const provider = provide(countingRooms, "r", mine, { every: 1_000, slowest: 1_000 });
    await vi.advanceTimersByTimeAsync(10);
    for (let n = 0; n < 20; n++) {
      mine.getText("content").insert(0, "x");
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(50);
    const before = reads;
    await vi.advanceTimersByTimeAsync(9_500);
    const polls = reads - before;
    provider.destroy();
    return { polls, typedLength: text(room).length };
  } finally {
    vi.useRealTimers();
  }
};

/**
 * The backend's rooms with its watch: a Y.Doc and a version per room, and a
 * watch that answers at once, when a room it names changes, or with nothing
 * after a while -- what `routes/collaboration.py` does.
 */
const createWatchedServer = (options: { isFailing?: () => boolean } = {}) => {
  const docs = new Map<string, Y.Doc>();
  const versions = new Map<string, number>();
  const pendingChecks = new Set<() => void>();
  const stats = { watches: 0, mostAtOnce: 0, failures: 0, reads: 0, watchRequests: [] as string[] };
  const doc = (name: string) => {
    let one = docs.get(name);
    if (!one) {
      docs.set(name, (one = new Y.Doc()));
      one.on("update", () => {
        versions.set(name, (versions.get(name) ?? 0) + 1);
        pendingChecks.forEach((check) => check());
      });
    }
    return one;
  };
  const version = (name: string) => `epoch.${versions.get(name) ?? 0}`;
  const rooms: Rooms = {
    read: async (name, since) => {
      stats.reads += 1;
      await later();
      const room = doc(name);
      return {
        update: b64(Y.encodeStateAsUpdate(room, since ? unb64(since) : undefined)),
        state: b64(Y.encodeStateVector(room)),
      };
    },
    send: async (name, update) => {
      await later();
      Y.applyUpdate(doc(name), unb64(update));
    },
    watch: (knownVersions) => {
      let cancel = () => {};
      const answer = new Promise<Record<string, string>>((resolve, reject) => {
        stats.watchRequests.push(Object.keys(knownVersions).sort().join(","));
        if (options.isFailing?.()) {
          stats.failures += 1;
          void later().then(() => reject(new Error("no such route")));
          return;
        }
        stats.watches += 1;
        stats.mostAtOnce = Math.max(stats.mostAtOnce, stats.watches);
        let hasSettled = false;
        const settle = (changes?: Record<string, string>) => {
          if (hasSettled) return;
          hasSettled = true;
          stats.watches -= 1;
          pendingChecks.delete(check);
          clearTimeout(timeout);
          if (changes) resolve(changes);
          else reject(new Error("canceled"));
        };
        const check = () => {
          const changes = Object.fromEntries(
            Object.keys(knownVersions)
              .map((name) => [name, version(name)])
              .filter(([name, now]) => now !== knownVersions[name]),
          );
          if (Object.keys(changes).length > 0) settle(changes);
        };
        const timeout = setTimeout(() => settle({}), 200);
        cancel = () => settle();
        pendingChecks.add(check);
        void later().then(check);
      });
      return Object.assign(answer, { cancel: () => cancel() });
    },
  };
  return { doc, rooms, stats };
};

/** Never polling soon enough to matter: what arrives, the watch told. */
const WATCH_ONLY = { every: 60_000, slowest: 60_000, safety: 60_000 };

/** A browser to itself: its one tab watches at once. */
const ownBrowser: Lead = (watch) => void watch();

/** One browser's lock, shared by its tabs: each watches in turn, first come first served. */
const oneBrowser = (): Lead => {
  let turn = Promise.resolve();
  return (watch) => {
    turn = turn.then(watch);
  };
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Two people (two browsers, so each watches), neither polling: one hears
 *  the other's typing, and both the server's own edit, from the watch. */
export const hearsWhatTheWatchTells = async () => {
  const server = createWatchedServer();
  server.doc("r").getText("content").insert(0, "x = 1\n");
  const a = new Y.Doc();
  const b = new Y.Doc();
  const fromA = provide({ ...server.rooms }, "r", a, WATCH_ONLY, ownBrowser);
  const fromB = provide({ ...server.rooms }, "r", b, WATCH_ONLY, ownBrowser);
  await Promise.all([waitForSync(fromA), waitForSync(fromB)]);

  b.getText("content").insert(text(b).length, "y = 2\n");
  await until(() => text(a).includes("y = 2"));
  const textHeardByA = text(a);

  server.doc("r").getText("content").insert(0, "# hint\n");
  await until(() => text(a).startsWith("# hint") && text(b).startsWith("# hint"));
  fromA.destroy();
  fromB.destroy();
  return { textHeardByA, a: text(a), b: text(b) };
};

/** Three rooms open in one tab: one watch at a time, naming all three; the
 *  rooms that leave drop out of it, and when the last leaves it is given up. */
export const oneWatchForEveryRoom = async () => {
  const server = createWatchedServer();
  const tab = { ...server.rooms };
  const names = ["one", "two", "three"];
  const providers = names.map((name) => provide(tab, name, new Y.Doc(), WATCH_ONLY, ownBrowser));
  await Promise.all(providers.map(waitForSync));
  await pause(300);
  const lastRequest = server.stats.watchRequests.at(-1);

  providers[0].destroy();
  await pause(300);
  const afterOneLeft = server.stats.watchRequests.at(-1);

  providers.slice(1).forEach((provider) => provider.destroy());
  await later();
  await later();
  return {
    mostAtOnce: server.stats.mostAtOnce,
    lastRequest,
    afterOneLeft,
    inFlightAfterAllLeft: server.stats.watches,
  };
};

/** `until`, with a deadline in time rather than in turns. */
const within = async (ms: number, condition: () => boolean) => {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await later();
};

/** A watch that stops answering (an older backend has no such route): the
 *  room reads at once, and polls from then on -- at its own pace, not at the
 *  pace the failing watch retries, which backs off. */
export const pollsWhenTheWatchFails = async () => {
  let isFailing = false;
  const server = createWatchedServer({ isFailing: () => isFailing });
  const mine = new Y.Doc();
  const provider = provide({ ...server.rooms }, "r", mine, { every: 5, slowest: 1_000, safety: 60_000 }, ownBrowser);
  await waitForSync(provider);

  server.doc("r").getText("content").insert(0, "told\n");
  await until(() => text(mine) === "told\n");
  const textWhileAnswering = text(mine);
  // Told, it does not also poll: `every` is 5 ms, and nothing changes here.
  await pause(20);
  const before = server.stats.reads;
  await pause(150);
  const quietReads = server.stats.reads - before;

  isFailing = true;
  // Five failures in, the watch next retries some 160 ms later: whatever
  // arrives before then, polling brought.
  await within(2_000, () => server.stats.failures >= 5);
  await pause(20);
  server.doc("r").getText("content").insert(text(server.doc("r")).length, "polled\n");
  await pause(60);
  provider.destroy();
  return { textWhileAnswering, quietReads, textAfterFailure: text(mine) };
};

/** Three tabs of one browser on one room, sharing its lock: one watch among
 *  them, never more. The others poll, and so still hear each other; when the
 *  watching tab closes, the next one takes the watch over. */
export const oneWatchForTheBrowser = async () => {
  const server = createWatchedServer();
  const lock = oneBrowser();
  const pollTiming = { every: 10, slowest: 1_000, safety: 60_000 };
  const [a, b, c] = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
  const [fromA, fromB, fromC] = [a, b, c].map((doc) => provide({ ...server.rooms }, "r", doc, pollTiming, lock));
  await Promise.all([fromA, fromB, fromC].map(waitForSync));

  b.getText("content").insert(0, "from B\n");
  await within(2_000, () => text(c) === "from B\n" && text(a) === "from B\n");
  const textHeardByC = text(c);

  fromA.destroy();
  await within(2_000, () => server.stats.watches === 1 && server.stats.watchRequests.length > 1);
  const watchesOnceAClosed = server.stats.watches;

  fromB.destroy();
  fromC.destroy();
  await later();
  await later();
  return {
    mostAtOnce: server.stats.mostAtOnce,
    textHeardByC,
    watchesOnceAClosed,
    watchesOnceAllClosed: server.stats.watches,
  };
};
