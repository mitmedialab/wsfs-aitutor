/**
 * Rooms kept by this app's own backend, for `COLLABORATION=none`: no
 * collaboration service at all, so a fresh clone runs with nothing to sign up
 * for and nothing extra to start.
 *
 * Two plain HTTP routes are the whole connection (`routes/collaboration.py`):
 * read what this client lacks, send what it typed. It POLLS rather than holds a
 * socket, so somebody else's typing arrives a second or two late -- fine for
 * the one person a workspace usually has, and for the server's own edits (the
 * tutor's, a restored version) reaching an open file. A class sharing a file
 * live wants `y-sweet` or `liveblocks`.
 *
 * WHAT A ROOM ASKS OF A PROVIDER (`room.svelte.ts`) holds here as for the
 * others: `synced` once the room's document has been read, `ahead` while
 * anything typed has not been confirmed, `handedOver` once it has. On
 * entering, the read answers where the room stands too, and whatever this
 * document holds beyond that -- typed while the network was away, or before a
 * provider was attached -- is sent first, as a sync step would.
 */
import * as Y from "yjs";

import type { Enter, Provider } from "../room.svelte";

/** The two routes, as the page reaches them; base64 both ways. */
export type Rooms = {
  read: (room: string, since: string) => Promise<{ update: string; state: string }>;
  send: (room: string, update: string) => Promise<unknown>;
};

export type Timing = {
  /** Between reads while the tab is in view. */
  every: number;
  /** The longest wait after failures, which back off from `every`. */
  slowest: number;
};

const TIMING: Timing = { every: 2_000, slowest: 30_000 };

const encoded = (bytes: Uint8Array) => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

const decoded = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** An update that changes nothing: two zero counts, structs and deletions. */
const empty = (update: Uint8Array) => update.length <= 2 && update.every((b) => b === 0);

const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/** One room's provider. Exported for its tests; the app goes through `local`. */
export const provide = (rooms: Rooms, room: string, doc: Y.Doc, timing = TIMING) => {
  /** Marks updates read from the room, so they are not sent straight back. */
  const origin = Symbol("the room");
  const pending: Uint8Array[] = [];
  const watchers = new Set<() => void>();
  const onSynced = new Set<() => void>();
  let synced = false;
  let destroyed = false;
  let sending = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** A read is on its way; `again` asks it to be followed by another at once. */
  let reading = false;
  let again = false;

  /** Nothing is on its way from a provider that was put down. */
  const ahead = () => !destroyed && (sending || pending.length > 0);
  const changed = () => watchers.forEach((watcher) => watcher());

  /**
   * Read the room now rather than at the next poll.
   *
   * WHY AFTER EVERY SEND. A tab saves the text it holds, straight away (see
   * `Workspace.svelte`'s `store`). Over a live connection that text already
   * has the other tabs' typing; polled, it could be two seconds behind, and
   * two people typing at once would each save their own half, the later save
   * overwriting the earlier. Reading after each send, a tab that is typing
   * hears the others as fast as it talks to the room, so the one that types
   * last -- and saves last -- saves both.
   *
   * One read at a time: a read already on its way is followed by another,
   * rather than joined by a second, so the poll never doubles up.
   */
  const soon = () => {
    if (destroyed || !synced) return;
    if (reading) {
      again = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(read, 0);
  };

  const flush = async () => {
    if (sending || destroyed || pending.length === 0) return;
    sending = true;
    const update = Y.mergeUpdates(pending.splice(0));
    try {
      await rooms.send(room, encoded(update));
      failures = 0;
      soon();
    } catch {
      pending.unshift(update);
      failures += 1;
    } finally {
      sending = false;
    }
    if (pending.length > 0 && !destroyed)
      setTimeout(flush, failures ? Math.min(timing.every * 2 ** failures, timing.slowest) : 0);
    changed();
  };

  const typed = (update: Uint8Array, from: unknown) => {
    if (from === origin || destroyed) return;
    const was = ahead();
    pending.push(update);
    if (!was) changed();
    if (synced) void flush();
  };

  const read = async () => {
    timer = undefined;
    if (destroyed) return;
    reading = true;
    try {
      const since = synced ? encoded(Y.encodeStateVector(doc)) : "";
      const { update, state } = await rooms.read(room, since);
      if (destroyed) return;
      const bytes = decoded(update);
      if (!empty(bytes)) Y.applyUpdate(doc, bytes, origin);
      if (!synced) {
        // What this document holds that the room does not, sent before
        // anything is said to be synced, so `handedOver` waits for it too.
        const missing = Y.encodeStateAsUpdate(doc, decoded(state));
        pending.length = 0;
        if (!empty(missing)) pending.push(missing);
        synced = true;
        changed();
        void flush();
        onSynced.forEach((handler) => handler());
        onSynced.clear();
      }
      failures = 0;
    } catch {
      failures += 1;
    } finally {
      reading = false;
    }
    if (destroyed) return;
    const wait = again
      ? 0
      : failures
        ? Math.min(timing.every * 2 ** failures, timing.slowest)
        : hidden()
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
   * same reason as `soon`, that text should have what the room has.
   *
   * A failure is left to the next poll: the save goes ahead with what this
   * tab has, as it would have without this.
   */
  const caughtUp = async () => {
    if (!synced || destroyed) return;
    try {
      const { update } = await rooms.read(room, encoded(Y.encodeStateVector(doc)));
      if (destroyed) return;
      const bytes = decoded(update);
      if (!empty(bytes)) Y.applyUpdate(doc, bytes, origin);
    } catch {
      // The poll will bring it.
    }
  };

  doc.on("update", typed);
  void read();

  const provider: Provider = {
    get synced() {
      return synced;
    },
    once: (_event, handler) => {
      if (synced) handler();
      else onSynced.add(handler);
    },
    watch: (watcher) => (watchers.add(watcher), () => watchers.delete(watcher)),
    ahead,
    handedOver: () =>
      new Promise<void>((done) => {
        if (!ahead()) return done();
        const watcher = () => {
          if (ahead()) return;
          watchers.delete(watcher);
          done();
        };
        watchers.add(watcher);
      }).then(caughtUp),
    destroy: () => {
      destroyed = true;
      clearTimeout(timer);
      doc.off("update", typed);
      // Anything still unsent stays in the document, and the next provider
      // attached to it sends it on entering. Told before the watchers go, so
      // a wait on `handedOver` ends with the provider rather than hanging.
      pending.length = 0;
      changed();
      watchers.clear();
      onSynced.clear();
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
  keepsWhatItCouldNotSend,
  pollsOnce,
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
    { opened: "print(1)\n"; aheadWhileSending: true; settled: false; other: "print(1)\nprint(2)\n" }
  >;
  /**
   * a document that already holds work the room lacks sends it on entering,
   * and `handedOver` waits for it -- the reattach after a lapse
   */
  export type Reattached = Expect<
    Invoke<typeof entersCarryingWhatTheRoomLacks, []>,
    "=",
    { aheadOnceSynced: true; room: "typed offline\n"; twice: false }
  >;
  /** an edit the server made (the tutor's, a restore) reaches an open file */
  export type Heard = Expect<Invoke<typeof hearsTheServer, []>, "=", "# hint\nx = 1\n">;
  /** a send that fails is kept and tried again, and nothing is said to be handed over until it lands */
  export type Retried = Expect<
    Invoke<typeof keepsWhatItCouldNotSend, []>,
    "=",
    { aheadAfterFailure: true; landed: "kept\n" }
  >;
  /**
   * A tab that has handed over has also heard what reached the room before
   * it, so the text it then stores is the room's -- the other tab's typing
   * included, however slowly it polls.
   */
  export type Stored = Expect<
    Invoke<typeof storesWhatTheRoomHolds, []>,
    "=",
    { stored: "# from A\nx = 41\ny = x  # from B\n"; room: "# from A\nx = 41\ny = x  # from B\n" }
  >;
  /**
   * Sending is followed by reading, whatever the poll's pace: a tab that is
   * typing hears the others as fast as it talks to the room.
   */
  export type HeardAfterSending = Expect<
    Invoke<typeof hearsRightAfterSending, []>,
    "=",
    "# from A\nx = 41\ny = x  # from B\n"
  >;
  /** However often sending asks for a read, the poll stays one poll. */
  export type PollsOnce = Expect<Invoke<typeof pollsOnce, []>, "=", { polled: 9; typed: 20 }>;
}
