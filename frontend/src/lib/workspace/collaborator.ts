/**
 * What a room is given of this machine and of the backend, in the app:
 * `persist`, this machine's own copy of each room's document, in IndexedDB,
 * with the last words of a page that is going in `localStorage`; and
 * `createHost`, the backend's routes about rooms (`Host`). Also which
 * generation of rooms the copies are of, and whose (`keepCopiesOf`), and `warmRoom`.
 *
 * The room itself is `room.svelte.ts`, which is written against the types of
 * these (`room-types.ts`), so that its tests can answer in memory.
 */
import { IndexeddbPersistence, storeState } from "y-indexeddb";
import * as Y from "yjs";
import type { Persist, Host } from "./room.svelte";
import { session, type Workspace } from "../wsfs";

/**
 * Asking the host to fill a room now, so opening the file later is instant.
 */
export const warmRoom = async (
  workspace: Pick<Workspace, "room">,
  entry: string,
): Promise<void> => {
  await workspace.room.warm(entry);
};

/**
 * Which generation of rooms this page's copies belong to: what the backend
 * said with the service (`collaboration/index.ts`), before any file opened.
 *
 * A COPY IS OF ONE ROOM, NOT OF ONE FILE. Its text carries the identities of
 * the room it was typed into, and a room made anew from the stored file --
 * after a change of service, `wsfs.collaboration.generation` on the backend --
 * is another document that happens to say the same words. Merged into it, the
 * old copy says everything twice. So each generation's copies have names of
 * their own, and a copy from another generation is never opened.
 *
 * Empty for the first generation, which has no name.
 */
let generation = "";
/**
 * Whose copies they are. On a computer that is shared, what somebody typed and
 * the server never had is in their copy: the next person to sign in would hand
 * it over as their own, or lose it where they may only read.
 */
let person = "";

/** What the names of this person's copies begin with. */
const prefixOf = () => (person ? `wsfs:${person}:` : "wsfs:");

/** Keep copies of this generation's rooms, for this person, from now on. */
export const keepCopiesOf = (current: string | null | undefined, who?: string) => {
  generation = current ?? "";
  person = who ?? "";
};

/** The name of this machine's copy of one room, in the current generation. */
export const copyName = (entry: string) => `${prefixOf()}${generation ? `${generation}:` : ""}${entry}`;

/**
 * Whether this person typed in this file here in a room of another generation:
 * this machine has a copy of that one, and none of today's. No, where the browser
 * can't list its databases.
 */
export const wasInAnOldRoom = async (entry: string): Promise<boolean> => {
  try {
    const names = (await indexedDB.databases()).map(({ name }) => name ?? "");
    const copies = names.filter((name) => name.startsWith(prefixOf()) && name.endsWith(`:${entry}`));
    return copies.length > 0 && !copies.includes(copyName(entry));
  } catch {
    return false;
  }
};

/**
 * WHAT WAS TYPED AS THE PAGE WENT. The copy is in IndexedDB, which has
 * committed nothing until a later turn of the event loop, and a page that is
 * closing gets none. With a network the last words go to the server in a
 * request that outlives the page; without one they were nowhere. So they are
 * put in `localStorage`, which has them when `setItem` returns (`stash.ts`),
 * as the update they are and not as text: read into the document again, they
 * are the same characters, once, whatever else has them too.
 */
const lastWords = (entry: string) => {
  const prefix = `${copyName(entry)}:last:`;
  return {
    keep: (update: Uint8Array) => {
      try {
        const bytes = Array.from(update, (byte) => String.fromCharCode(byte)).join("");
        localStorage.setItem(prefix + session, btoa(bytes));
      } catch {
        /* Full, forbidden, or absent: then the copy is all there is. */
      }
    },
    /** Put into `doc` what pages left; returns how to forget it, once it is kept better. */
    readInto: (doc: Y.Doc): (() => void) | undefined => {
      try {
        const keys = Object.keys(localStorage).filter((key) => key.startsWith(prefix));
        for (const key of keys)
          try {
            Y.applyUpdate(doc, Uint8Array.from(atob(localStorage.getItem(key) ?? ""), (char) => char.charCodeAt(0)));
          } catch {
            /* Not an update: nothing in it to have, and it goes with the rest. */
          }
        return keys.length === 0 ? undefined : () => keys.forEach((key) => localStorage.removeItem(key));
      } catch {
        return undefined;
      }
    },
  };
};

/** How long a room waits for its copy before opening without it. */
const PATIENCE_MS = 5_000;
/** How long after the disk refused to try it again. */
const RETRY_MS = 5_000;

/**
 * This machine's own copy, kept under the entry's id (and the person's and the generation's).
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

  const last = lastWords(entry);
  const load = async () => {
    await begin();
    const forget = last.readInto(doc);
    if (forget && persistence) void storeState(persistence, true).then(forget, () => undefined);
  };

  return {
    whenLoaded: load(),
    keepAsThePageGoes: last.keep,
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

/**
 * Everything a room asks of this host.
 *
 * Taken FROM THE CLIENT rather than built from a path and a bare `fetch`.
 * These endpoints are scoped by workspace and authorized like every other,
 * and a hand-built path had nowhere to keep either -- which is how they went
 * on calling routes that had moved, and then calling them unauthenticated.
 */
export const createHost = (workspace: Pick<Workspace, "room">): Host => ({
  settle: (entry) => workspace.room.settle(entry),
  open: (entry) => workspace.room.open(entry),
  isWhole: (entry) => workspace.room.isWhole(entry),
  markStored: (entry, version) => workspace.room.reportStore(entry, version),
  handOver: (entry, update, options) => workspace.room.handOver(entry, update, options),
});

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`). Erased like
// every other type: nothing here reaches a build.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { acrossGenerations, clearUnderACopy, closeBeforeTheDisk, inAnOldRoom, namesOf, openWithoutADisk, stopTwice, twoPeople } from "./collaborator.harness";

declare namespace keepCopiesOf {
  /**
   * WHAT THIS IS FOR: a copy is only ever read back into its own generation's
   * rooms. After a reset this machine starts afresh, with what it typed before
   * left where it was -- not merged into a room made anew, where it would say
   * everything twice -- and it is found again if that generation comes back.
   */
  export type AcrossAReset = Expect<
    Invoke<typeof acrossGenerations, []>,
    "=",
    { first: "typed before "; next: ""; nextAgain: "typed after"; back: "typed before " }
  >;
}

declare namespace keepCopiesOf {
  /** One computer, two people: neither is given what the other typed. */
  export type SharedComputer = Expect<
    Invoke<typeof twoPeople, []>,
    "=",
    { ben: ""; ada: "Ada's"; cleoTyped: false; adaTyped: true }
  >;
}

declare namespace wasInAnOldRoom {
  export type AcrossAReset = Expect<
    Invoke<typeof inAnOldRoom, []>,
    "=",
    { before: false; after: true; neverOpened: false; typedAgain: false }
  >;
}

declare namespace copyName {
  /** the first generation has no name */
  export type First = Expect<Invoke<typeof namesOf, [generation: null]>, "=", "wsfs:E-1">;

  /** a later generation's never meet them */
  export type Later = Expect<Invoke<typeof namesOf, [generation: "G-2"]>, "=", "wsfs:G-2:E-1">;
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

  /**
   * A page closed before the disk has what was typed last: the next one to
   * open the file has it, once, and so has the copy from then on.
   */
  export type ClosedBeforeTheDisk = Expect<
    Invoke<typeof closeBeforeTheDisk, []>,
    "=",
    { onOpen: "typed, and last"; again: "typed, and last"; notesLeft: 0 }
  >;

  /** With no IndexedDB at all a room has no copy, and opens all the same. */
  export type WithoutADisk = Expect<Invoke<typeof openWithoutADisk, []>, "=", { reachedTheRoom: ["typed"] }>;
}
