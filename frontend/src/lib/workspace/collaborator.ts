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

const copiesOf = (entry: string) => `document:${person}:${entry}:`;
/** The name of this machine's copy of one of a file's documents. Two of them never meet: see `Room.document`. */
export const copyName = (entry: string, document: string) => `${copiesOf(entry)}${document}`;

/**
 * Which copies there are is written in `localStorage`, under the name of each: that it
 * has something, or that somebody is putting what it had elsewhere.
 */
type Note = "kept" | "handed over";
const readNote = (copy: string) => {
  try {
    return localStorage.getItem(copy);
  } catch {
    return null;
  }
};
const note = (copy: string, is: Note) => {
  if (readNote(copy) === is) return;
  try {
    localStorage.setItem(copy, is);
  } catch {
    // Full, or not to be had: then the copy is found once the backend says which document it is.
  }
};

/** How long a room waits for its copy before opening without it. */
const PATIENCE_MS = 5_000;
/** How long after the disk refused to try it again. */
const RETRY_MS = 5_000;

/**
 * This machine's own copy, kept under the document's name (and the person's).
 *
 * Keyed so, rather than by session, so that the next tab to open the same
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
const keep: Persist["keep"] = (entry, document, doc) => {
  const name = copyName(entry, document);
  note(name, "kept");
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
      const opening = new IndexeddbPersistence(name, doc);
      persistence = opening;
      doc.off("update", opening._storeUpdate);
      opening.once("synced", () => resolve());
      setTimeout(resolve, PATIENCE_MS);
      opening._db.catch(() => {
        if (persistence === opening) letGo();
        resolve();
      });
    });

  const store = (update: Uint8Array, origin: unknown) => {
    // Another tab may have handed over what was there before.
    if (origin !== persistence) note(name, "kept");
    try {
      persistence?._storeUpdate(update, origin);
    } catch {
      letGo();
      refusedAt = -Infinity;
    }
    if (persistence === undefined && Date.now() - refusedAt >= RETRY_MS) void begin();
  };
  doc.on("update", store);

  return {
    whenLoaded: begin(),
    stop: async () => {
      doc.off("update", store);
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
    handOver: () => {
      note(name, "handed over");
      return () => {
        if (readNote(name) === "handed over") localStorage.removeItem(name);
      };
    },
  };
};

export const persist: Persist = {
  keep,
  documentsOf: (entry) => {
    try {
      const names = Object.keys(localStorage).filter((name) => name.startsWith(copiesOf(entry)));
      return names.map((name) => name.slice(copiesOf(entry).length));
    } catch {
      return [];
    }
  },
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`). Erased like
// every other type: nothing here reaches a build.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { clearUnderACopy, handOver, openWithoutADisk, stopTwice, twoDocuments, twoPeople } from "./collaborator.harness";

declare namespace keepCopiesFor {
  /** One computer, two people: neither is given what the other typed. */
  export type SharedComputer = Expect<Invoke<typeof twoPeople, []>, "=", { ben: ""; ada: "Ada's" }>;
}

declare namespace persist {
  /** Nothing of one document of a file is ever read into another, and each is known of. */
  export type AnotherDocument = Expect<Invoke<typeof twoDocuments, []>, "=", { had: [[], ["D-1"], ["D-1", "D-2"]]; second: "" }>;

  /** A copy is known of until what it had is elsewhere, and longer if another tab typed in it meanwhile, or does later. */
  export type HandedOver = Expect<
    Invoke<typeof handOver, []>,
    "=",
    { meanwhile: ["D-1"]; then: []; typedMeanwhile: ["D-1"]; typedLater: ["D-1"] }
  >;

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
