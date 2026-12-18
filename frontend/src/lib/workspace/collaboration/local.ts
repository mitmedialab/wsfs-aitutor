/**
 * Rooms kept by this app's own backend, for `COLLABORATION=none`: no
 * collaboration service at all, so a fresh clone runs with nothing to sign up
 * for and nothing extra to start.
 *
 * Plain HTTP routes are the whole connection (`routes/collaboration.py`):
 * read what this client lacks, send what it typed, and WATCH -- one request,
 * held open by the backend, for every room this tab has, answered the moment
 * one of them changes. So somebody else's typing, and the server's own edits
 * (the tutor's, a restored version), arrive about as fast as over a socket,
 * and the room is read then. What the backend cannot do here is cursors; a
 * class sharing a file live wants `y-sweet` or `liveblocks` for those, and a
 * deployment has to choose one of them anyway.
 *
 * ONE WATCH PER BROWSER, not per room or per tab (`watcher`, `Lead`): a
 * browser keeps six connections to a host over HTTP/1.1, as the development
 * server speaks, SHARED BY EVERY TAB, and each tab's event stream already
 * holds one. With a watch per tab as well, three tabs of one workspace held
 * all six: every save and every read waited behind them, and three people on
 * one board in one browser each saw work their file never got. So the tab
 * holding the browser's lock watches, for every room it has; its other tabs
 * poll every `timing.every`, and one of them takes the watch over when that
 * tab closes. Two people are two browsers, and each watches.
 *
 * While a watch is answering, each room still reads on its own every
 * `timing.safety`, in case one was missed. If the watch fails -- an older
 * backend has no such route -- every room is read at once and then polled
 * every `timing.every`, as before there was a watch.
 *
 * WHAT A ROOM ASKS OF A PROVIDER (`room-types.ts`) holds here as for the
 * others: `synced` once the room's document has been read, `ahead` while
 * anything typed has not been confirmed, `waitForHandOver` resolving once it has. On
 * entering, the read answers where the room stands too, and whatever this
 * document holds beyond that -- typed while the network was away, or before a
 * provider was attached -- is sent first, as a sync step would.
 */
import * as Y from "yjs";

import type { Enter, Provider } from "../room.svelte";

/** The routes, as the page reaches them; base64 both ways. */
export type Rooms = {
  read: (room: string, since: string) => Promise<{ update: string; state: string }>;
  send: (room: string, update: string) => Promise<unknown>;
  /**
   * Each room asked about, with the version of it last heard of (null for
   * none yet), answered with those whose version is now another -- at once,
   * or when one changes, or with none after a while. `cancel`, when the
   * promise has it, gives the request up.
   */
  watch?: (rooms: Record<string, string | null>) => Promise<Record<string, string>> & { cancel?: () => void };
};

export type Timing = {
  /** Between reads while the tab is in view, with no watch answering. */
  every: number;
  /** The longest wait after failures, which back off from `every`. */
  slowest: number;
  /** Between reads while a watch is answering: only for what it missed. */
  safety?: number;
};

const TIMING: Timing = { every: 2_000, slowest: 30_000, safety: 20_000 };

/**
 * Who in this browser may hold the watch: calls `watch` once this tab may,
 * and this tab holds it until the promise `watch` returns settles.
 */
export type Lead = (watch: () => Promise<void>) => void;

/**
 * One tab at a time, through the browser's Web Locks, which every tab of this
 * origin shares and which a closed tab gives up by itself. Where there are no
 * locks, every tab watches.
 */
const ONE_TAB_AT_A_TIME: Lead = (watch) => {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks) void locks.request("wsfs-rooms-watch", watch);
  else void watch();
};

const encode = (bytes: Uint8Array) => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** An update that changes nothing: two zero counts, structs and deletions. */
const empty = (update: Uint8Array) => update.length <= 2 && update.every((b) => b === 0);

const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/** What a room's provider has of the tab's one watch. */
type SharedWatch = {
  /** Call `onChange` whenever this room may have changed; the returned function stops. */
  join: (room: string, onChange: () => void) => () => void;
  /** The last watch was answered: changes are being told, not waited for. */
  isAnswering: () => boolean;
};

const watchers = new WeakMap<Rooms, SharedWatch>();

/**
 * The one watch every room made from these `rooms` shares (see the header).
 * Exported for its tests; providers find theirs through `getWatcher`.
 */
export const watcher = (
  rooms: Rooms & Required<Pick<Rooms, "watch">>,
  timing: Timing = TIMING,
  lead: Lead = ONE_TAB_AT_A_TIME,
): SharedWatch => {
  const listeners = new Map<string, Set<() => void>>();
  /** The version each room was last heard at: what the next watch asks after. */
  const heardVersions = new Map<string, string>();
  let isWatchAnswering = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingWatch: (Promise<unknown> & { cancel?: () => void }) | undefined;
  /** Bumped by every restart: an answer to an older watch is not listened to. */
  let round = 0;
  /** This tab holds the browser's watch; `release` gives it up. */
  let isLeading = false;
  /** The watch is asked for, and not yet had. */
  let wanted = false;
  let release: (() => void) | undefined;

  const tell = (room: string) => listeners.get(room)?.forEach((listener) => listener());

  const ask = async () => {
    timer = undefined;
    if (!isLeading || listeners.size === 0) return;
    const mine = ++round;
    const call = rooms.watch(Object.fromEntries([...listeners.keys()].map((room) => [room, heardVersions.get(room) ?? null])));
    pendingWatch = call;
    let wait = 0;
    try {
      const changes = await call;
      if (mine !== round) return;
      isWatchAnswering = true;
      failures = 0;
      for (const [room, version] of Object.entries(changes)) {
        if (!listeners.has(room)) continue;
        heardVersions.set(room, version);
        tell(room);
      }
    } catch {
      if (mine !== round) return;
      const wasAnswering = isWatchAnswering;
      isWatchAnswering = false;
      failures += 1;
      // Rooms waiting on the watch's slower pace read now, and poll from here.
      if (wasAnswering) [...listeners.keys()].forEach(tell);
      wait = Math.min(timing.every * 2 ** failures, timing.slowest);
    }
    if (pendingWatch === call) pendingWatch = undefined;
    if (listeners.size > 0) timer = setTimeout(ask, wait);
  };

  /** Ask again about the rooms as they are now, giving up a watch on the rooms as they were. */
  const restart = () => {
    round += 1;
    pendingWatch?.cancel?.();
    pendingWatch = undefined;
    clearTimeout(timer);
    timer = isLeading && listeners.size > 0 ? setTimeout(ask, 0) : undefined;
  };
  /** Wait for the browser's watch, once; meanwhile this tab's rooms poll. */
  const want = () => {
    if (isLeading || wanted) return;
    wanted = true;
    lead(
      () =>
        new Promise<void>((resolve) => {
          wanted = false;
          if (listeners.size === 0) return resolve();
          isLeading = true;
          release = () => {
            isLeading = false;
            isWatchAnswering = false;
            release = undefined;
            resolve();
          };
          restart();
        }),
    );
  };

  return {
    join: (room, onChange) => {
      const fresh = !listeners.has(room);
      if (fresh) listeners.set(room, new Set());
      listeners.get(room)!.add(onChange);
      if (fresh) {
        if (isLeading) restart();
        else want();
      }
      return () => {
        const those = listeners.get(room);
        if (!those?.delete(onChange) || those.size > 0) return;
        listeners.delete(room);
        heardVersions.delete(room);
        // A watch on one room too many answers soon enough; none at all
        // stops, and lets another tab of this browser watch.
        if (listeners.size > 0) return;
        restart();
        release?.();
      };
    },
    isAnswering: () => isLeading && isWatchAnswering,
  };
};

const getWatcher = (rooms: Rooms, timing: Timing, lead?: Lead): SharedWatch | undefined => {
  const { watch } = rooms;
  if (!watch) return undefined;
  let one = watchers.get(rooms);
  if (!one) watchers.set(rooms, (one = watcher({ ...rooms, watch }, timing, lead)));
  return one;
};

/** One room's provider. Exported for its tests; the app goes through `local`. */
export const provide = (rooms: Rooms, room: string, doc: Y.Doc, timing = TIMING, lead?: Lead) => {
  /** Marks updates read from the room, so they are not sent straight back. */
  const origin = Symbol("the room");
  const pending: Uint8Array[] = [];
  const watchers = new Set<() => void>();
  const syncListeners = new Set<() => void>();
  let synced = false;
  let destroyed = false;
  let isSending = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** A read is on its way; `again` asks it to be followed by another at once. */
  let isReading = false;
  let again = false;

  /** Nothing is on its way from a provider that was put down. */
  const ahead = () => !destroyed && (isSending || pending.length > 0);
  const notifyWatchers = () => watchers.forEach((watcher) => watcher());

  /**
   * Read the room now rather than at the next poll.
   *
   * WHY AFTER EVERY SEND. A tab saves the text it holds, straight away (see
   * `SharedTextFile.store`, in `../open-file.svelte.ts`). Over a live
   * connection that text already has the other tabs' typing; polled, it could
   * be two seconds behind, and two people typing at once would each save
   * their own half, the later save overwriting the earlier. Reading after
   * each send, a tab that is typing hears the others as fast as it talks to
   * the room, so the one that types last -- and saves last -- saves both.
   *
   * One read at a time: a read already on its way is followed by another,
   * rather than joined by a second, so the poll never doubles up.
   */
  const readSoon = () => {
    if (destroyed || !synced) return;
    if (isReading) {
      again = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(read, 0);
  };

  const flush = async () => {
    if (isSending || destroyed || pending.length === 0) return;
    isSending = true;
    const update = Y.mergeUpdates(pending.splice(0));
    try {
      await rooms.send(room, encode(update));
      failures = 0;
      readSoon();
    } catch {
      pending.unshift(update);
      failures += 1;
    } finally {
      isSending = false;
    }
    if (pending.length > 0 && !destroyed)
      setTimeout(flush, failures ? Math.min(timing.every * 2 ** failures, timing.slowest) : 0);
    notifyWatchers();
  };

  const queueLocalUpdate = (update: Uint8Array, from: unknown) => {
    if (from === origin || destroyed) return;
    const wasAhead = ahead();
    pending.push(update);
    if (!wasAhead) notifyWatchers();
    if (synced) void flush();
  };

  const read = async () => {
    timer = undefined;
    if (destroyed) return;
    isReading = true;
    try {
      const since = synced ? encode(Y.encodeStateVector(doc)) : "";
      const { update, state } = await rooms.read(room, since);
      if (destroyed) return;
      const bytes = decode(update);
      if (!empty(bytes)) Y.applyUpdate(doc, bytes, origin);
      if (!synced) {
        // What this document holds that the room does not, sent before
        // anything is said to be synced, so `waitForHandOver` waits for it too.
        const missing = Y.encodeStateAsUpdate(doc, decode(state));
        pending.length = 0;
        if (!empty(missing)) pending.push(missing);
        synced = true;
        notifyWatchers();
        void flush();
        syncListeners.forEach((handler) => handler());
        syncListeners.clear();
      }
      failures = 0;
    } catch {
      failures += 1;
    } finally {
      isReading = false;
    }
    if (destroyed) return;
    const wait = again
      ? 0
      : failures
        ? Math.min(timing.every * 2 ** failures, timing.slowest)
        : watch?.isAnswering()
          ? (timing.safety ?? TIMING.safety!)
          : isHidden()
            ? timing.every * 5
            : timing.every;
    again = false;
    timer = setTimeout(read, wait);
  };

  /**
   * Hear, now, whatever reached the room before this tab's own work did.
   *
   * WHY HANDING OVER ENDS WITH THIS. `Room.store` hands over and then saves
   * the text it holds, as a reopened file does for work nobody saved. For the
   * same reason as `readSoon`, that text should have what the room has.
   *
   * A failure is left to the next poll: the save goes ahead with what this
   * tab has, as it would have without this.
   */
  const catchUp = async () => {
    if (!synced || destroyed) return;
    try {
      const { update } = await rooms.read(room, encode(Y.encodeStateVector(doc)));
      if (destroyed) return;
      const bytes = decode(update);
      if (!empty(bytes)) Y.applyUpdate(doc, bytes, origin);
    } catch {
      // The poll will bring it.
    }
  };

  doc.on("update", queueLocalUpdate);
  const watch = getWatcher(rooms, timing, lead);
  const unwatch = watch?.join(room, () => readSoon());
  void read();

  const provider: Provider = {
    get synced() {
      return synced;
    },
    once: (_event, handler) => {
      if (synced) handler();
      else syncListeners.add(handler);
    },
    watch: (watcher) => (watchers.add(watcher), () => watchers.delete(watcher)),
    ahead,
    waitForHandOver: () =>
      new Promise<void>((resolve) => {
        if (!ahead()) return resolve();
        const watcher = () => {
          if (ahead()) return;
          watchers.delete(watcher);
          resolve();
        };
        watchers.add(watcher);
      }).then(catchUp),
    destroy: () => {
      destroyed = true;
      clearTimeout(timer);
      unwatch?.();
      doc.off("update", queueLocalUpdate);
      // Anything still unsent stays in the document, and the next provider
      // attached to it sends it on entering. Told before the watchers go, so
      // a wait on `waitForHandOver` ends with the provider rather than hanging.
      pending.length = 0;
      notifyWatchers();
      watchers.clear();
      syncListeners.clear();
    },
  };
  return provider;
};

/** Rooms on this app's own backend (`COLLABORATION=none`). */
export const local =
  (rooms: Rooms, timing?: Timing): Enter =>
  (entry, doc) => ({ provider: provide(rooms, entry, doc, timing), leave: () => {} });

import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  entersCarryingWhatTheRoomLacks,
  hearsTheServer,
  hearsRightAfterSending,
  hearsWhatTheWatchTells,
  keepsWhatItCouldNotSend,
  oneWatchForEveryRoom,
  oneWatchForTheBrowser,
  pollsOnce,
  pollsWhenTheWatchFails,
  storesWhatTheRoomHolds,
  twoTabsConverge,
} from "./local.harness";

declare namespace provide {
  /**
   * synced once read, with the room's text in the document; typing is ahead
   * until the room has it, and then it is the room's
   */
  export type TwoTabs = Expect<
    Invoke<typeof twoTabsConverge, []>,
    "=",
    { openedText: "print(1)\n"; aheadWhileSending: true; aheadOnceHandedOver: false; other: "print(1)\nprint(2)\n" }
  >;
  /**
   * a document that already holds work the room lacks sends it on entering,
   * and `waitForHandOver` waits for it -- the reattach after a lapse
   */
  export type Reattachment = Expect<
    Invoke<typeof entersCarryingWhatTheRoomLacks, []>,
    "=",
    { aheadOnceSynced: true; room: "typed offline\n"; twice: false }
  >;
  /** an edit the server made (the tutor's, a restore) reaches an open file */
  export type ServerEdit = Expect<Invoke<typeof hearsTheServer, []>, "=", "# hint\nx = 1\n">;
  /** a send that fails is kept and tried again, and nothing is said to be handed over until it lands */
  export type Retry = Expect<
    Invoke<typeof keepsWhatItCouldNotSend, []>,
    "=",
    { aheadAfterFailure: true; landedText: "kept\n" }
  >;
  /**
   * A tab that has handed over has also heard what reached the room before
   * it, so the text it then stores is the room's -- the other tab's typing
   * included, however slowly it polls.
   */
  export type StoreAfterHandOver = Expect<
    Invoke<typeof storesWhatTheRoomHolds, []>,
    "=",
    { storedText: "# from A\nx = 41\ny = x  # from B\n"; room: "# from A\nx = 41\ny = x  # from B\n" }
  >;
  /**
   * Sending is followed by reading, whatever the poll's pace: a tab that is
   * typing hears the others as fast as it talks to the room.
   */
  export type ReadAfterSend = Expect<
    Invoke<typeof hearsRightAfterSending, []>,
    "=",
    "# from A\nx = 41\ny = x  # from B\n"
  >;
  /** However often sending asks for a read, the poll stays one poll. */
  export type PollsOnce = Expect<Invoke<typeof pollsOnce, []>, "=", { polls: 9; typedLength: 20 }>;
  /**
   * Neither tab polling soon enough to matter, each hears the other's
   * typing, and both hear the server's own edit, because the watch told them.
   */
  export type WatchDelivery = Expect<
    Invoke<typeof hearsWhatTheWatchTells, []>,
    "=",
    { textHeardByA: "x = 1\ny = 2\n"; a: "# hint\nx = 1\ny = 2\n"; b: "# hint\nx = 1\ny = 2\n" }
  >;
  /**
   * One watch in flight however many rooms a tab has open, naming each;
   * a room that leaves drops out, and the last to leave gives it up.
   */
  export type OneWatch = Expect<
    Invoke<typeof oneWatchForEveryRoom, []>,
    "=",
    { mostAtOnce: 1; lastRequest: "one,three,two"; afterOneLeft: "three,two"; inFlightAfterAllLeft: 0 }
  >;
  /**
   * Three tabs of one browser: one watch among them, since they share the
   * browser's six connections. The others poll and still hear each other, and
   * when the watching tab closes another takes the watch over.
   */
  export type OneWatchForTheBrowser = Expect<
    Invoke<typeof oneWatchForTheBrowser, []>,
    "=",
    { mostAtOnce: 1; textHeardByC: "from B\n"; watchesOnceAClosed: 1; watchesOnceAllClosed: 0 }
  >;
  /**
   * While the watch answers, a room reads when told and not on a timer; a
   * watch that fails sends every room back to polling, at once.
   */
  export type FallsBack = Expect<
    Invoke<typeof pollsWhenTheWatchFails, []>,
    "=",
    { textWhileAnswering: "told\n"; quietReads: 0; textAfterFailure: "told\npolled\n" }
  >;
}
