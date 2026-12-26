/**
 * This machine's own copy of each open file's document, in IndexedDB
 * (`persist`), and whose the copies are (`keepCopiesFor`).
 *
 * The room itself is `room.svelte.ts`, which is written against the type of
 * `persist` (`room-types.ts`), so that its tests can keep copies in memory.
 */
import { IndexeddbPersistence, storeState } from "y-indexeddb";
import type { Persist } from "./room.svelte";

/**
 * Whose copies they are. On a computer that is shared, what somebody typed and
 * the server never had is in their copy: the next person to sign in would save
 * it as their own, or lose it where they may only read.
 */
let person = "";

/** Keep copies for this person from now on. Called before any file opens. */
export const keepCopiesFor = (who?: string) => {
  person = who ?? "";
};

/** The name of this machine's copy of one file's document. */
export const copyName = (entry: string) => `document:${person}:${entry}`;

/** How long a room waits for its copy before opening without it. */
const PATIENCE_MS = 5_000;
/** How long after the disk refused to try it again. */
const RETRY_MS = 5_000;

/**
 * This machine's own copy, kept under the entry's id (and the person's).
 *
 * Keyed by entry rather than by session so that the next tab to open the same
 * file finds it -- which is the whole point: work reaches here the moment it
 * is typed, and outlives the tab that typed it.
 *
 * A COPY IS WORTH HAVING AND NEVER WORTH THE ROOM. `y-indexeddb` stores each
 * change from the document's own `update` event, and once its connection is
 * closed -- site data cleared, a browser short of room -- that throws, which
 * stops every listener after it: the one that sends the change to the room
 * among them. What was typed from then on went nowhere. So a store that
 * throws is let go of here, and a new one begins with all the document says.
 */
export const persist: Persist = (entry, doc) => {
  let persistence: IndexeddbPersistence | undefined;
  let refusedAt = -Infinity;

  const letGo = () => {
    const refused = persistence;
    persistence = undefined;
    refusedAt = Date.now();
    refused?.destroy().catch(() => undefined);
  };

  /** Settles when the copy is in the document, or there is none to be had. */
  const begin = (): Promise<void> =>
    new Promise((resolve) => {
      if (typeof indexedDB === "undefined") return resolve();
      const opening = new IndexeddbPersistence(copyName(entry), doc);
      persistence = opening;
      doc.off("update", opening._storeUpdate);
      opening.once("synced", () => resolve());
      setTimeout(resolve, PATIENCE_MS);
      opening._db.catch(() => {
        if (persistence === opening) letGo();
        resolve();
      });
    });

  const keep = (update: Uint8Array, origin: unknown) => {
    try {
      persistence?._storeUpdate(update, origin);
    } catch {
      letGo();
      refusedAt = -Infinity;
    }
    if (persistence === undefined && Date.now() - refusedAt >= RETRY_MS) void begin();
  };
  doc.on("update", keep);

  return {
    whenLoaded: begin(),
    stop: async () => {
      doc.off("update", keep);
      if (persistence === undefined) return;
      /**
       * The flush is best effort, and it has to be: a store that is already
       * closing throws from `storeState`, and that throw used to abandon the
       * flush of every other room beside this one. See
       * `persist.DoubleStop`, and `Rooms.OneBrokenFlush`.
       */
      try {
        await storeState(persistence, true);
      } catch {
        /** Nothing to do about it, and nothing worth stopping for. */
      }
      try {
        await persistence.destroy();
      } catch {
        /** Already gone, which is where this was trying to get to. */
      }
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`). Erased like
// every other type: nothing here reaches a build.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { clearUnderACopy, openWithoutADisk, stopTwice, twoPeople } from "./collaborator.harness";

declare namespace keepCopiesFor {
  /** One computer, two people: neither is given what the other typed. */
  export type SharedComputer = Expect<Invoke<typeof twoPeople, []>, "=", { ben: ""; ada: "Ada's" }>;
}

declare namespace persist {
  /**
   * Putting a copy down twice -- a second teardown, or a browser tearing the
   * page down around the first -- never throws, and what was typed is kept.
   */
  export type DoubleStop = Expect<
    Invoke<typeof stopTwice, []>,
    "=",
    { once: "resolved"; twice: "resolved"; keptText: "typed" }
  >;

  /**
   * SITE DATA CLEARED UNDER AN OPEN PAGE. Every change goes on reaching the
   * listeners after the copy's -- the provider is one, and it sends the
   * change to the room -- and the copy is made again, whole.
   */
  export type ClearedUnderThePage = Expect<
    Invoke<typeof clearUnderACopy, []>,
    "=",
    { reachedTheRoom: ["before", "after", "and more"]; keptText: "before after and more " }
  >;

  /** With no IndexedDB at all a room has no copy, and opens all the same. */
  export type WithoutADisk = Expect<Invoke<typeof openWithoutADisk, []>, "=", { reachedTheRoom: ["typed"] }>;
}
