/**
 * One participant, as a test can drive one.
 *
 * The protocol itself is NOT here any more -- it is in `room.svelte.ts`, which
 * is the same code `Workspace.svelte` runs. That is the point: what these two
 * browsers prove is now a claim about the component a user touches rather than
 * about a second implementation that merely resembled it.
 *
 * What is left here is everything a scenario needs and a widget does not: the
 * identity to connect as, a network that can be taken away and given back, and
 * the snapshot/reconstruction round trip. It is still separate from
 * `Workspace.svelte` on purpose -- the claims are about what happens BETWEEN
 * two clients, and a monaco instance in the middle would only make a failure
 * harder to place.
 */
import { IndexeddbPersistence, storeState } from "y-indexeddb";
import type { Persist, Host } from "./room.svelte";
import type { Workspace } from "../wsfs";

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
 * Empty for the first generation, whose copies keep the names they always
 * had: putting this in place costs nobody their copies.
 */
let generation = "";

/** Keep copies of this generation's rooms from now on (see `generation`). */
export const keepCopiesOf = (current: string | null | undefined) => {
  generation = current ?? "";
};

/** The name of this machine's copy of one room, in the current generation. */
export const copyName = (entry: string) =>
  generation ? `wsfs:${generation}:${entry}` : `wsfs:${entry}`;

/**
 * This machine's own copy, kept under the entry's id (and the generation's).
 *
 * Keyed by entry rather than by session so that the next tab to open the same
 * file finds it -- which is the whole point: work reaches here the moment it
 * is typed, and outlives the tab that typed it.
 */
export const persisting: Persist = (entry, doc) => {
  const persistence = new IndexeddbPersistence(copyName(entry), doc);
  return {
    loaded: persistence.whenSynced.then(() => undefined),
    stop: async () => {
      /**
       * The flush is best effort, and it has to be: a store that is already
       * closing throws from `storeState`, and that throw used to abandon the
       * flush of every other room beside this one. See
       * `persisting.StoppedTwice`, and `Rooms.OneBrokenFlush`.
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
export const hostedIn = (workspace: Pick<Workspace, "room">): Host => ({
  settle: (entry) => workspace.room.settle(entry),
  stored: (entry, version) => workspace.room.reportStore(entry, version),
  handOver: (entry, update) => workspace.room.handOver(entry, update),
});

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`). Erased like
// every other type: nothing here reaches a build.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { acrossGenerations, namesOf, stoppedTwice } from "./collaborator.harness";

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

declare namespace copyName {
  /** the first generation's copies keep the names they had before generations */
  export type First = Expect<Invoke<typeof namesOf, [generation: null]>, "=", "wsfs:E-1">;

  /** a later generation's never meet them */
  export type Later = Expect<Invoke<typeof namesOf, [generation: "G-2"]>, "=", "wsfs:G-2:E-1">;
}

declare namespace persisting {
  /**
   * Putting a copy down twice -- a second teardown, or a browser tearing the
   * page down around the first -- never throws, and what was typed is kept.
   */
  export type StoppedTwice = Expect<
    Invoke<typeof stoppedTwice, []>,
    "=",
    { once: "resolved"; twice: "resolved"; kept: "typed" }
  >;
}
