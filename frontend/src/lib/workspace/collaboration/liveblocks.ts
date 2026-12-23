/**
 * THE ONE PLACE LIVEBLOCKS IS NAMED: its client and its Yjs provider, turned
 * into the `Enter` a room asks for (`room-types.ts`).
 *
 * Nothing else in the app knows which service carries the documents. A room
 * needs a Yjs provider that can say four things -- synced, still holding
 * changes the server has not confirmed (`ahead`), a promise for when it no
 * longer is (`waitForHandOver`), and a way to be told when that changes (`watch`)
 * -- plus, for other people's carets in code and cursors on the whiteboard,
 * a Yjs awareness. Any provider that can say them is a drop-in replacement:
 * `ysweet.ts` and `local.ts` beside this one are two, and Hocuspocus
 * (`unsyncedChanges`) or y-websocket with an acknowledgment would be others.
 * `index.ts` picks one, as the backend's `COLLABORATION` says. See
 * `COLLABORATION.md`.
 *
 * The backend's half is `backend/wsfs/collaboration/` -- create a room, read
 * its document, send it an update -- and is just as replaceable.
 */
import { createClient } from "@liveblocks/client";
import { LiveblocksYjsProvider } from "@liveblocks/yjs";
import type * as Y from "yjs";

import type { Enter } from "../room.svelte";

/**
 * Told whenever something changes that a room asks this provider about.
 *
 * THE PROVIDER'S OWN EVENTS, not the client's `syncStatus`. That one is about
 * every room of the page together: with two files typed into, the first was
 * told nothing when the service had confirmed it, until the second was too,
 * and a lost connection was not told at all.
 */
const watch = (provider: LiveblocksYjsProvider, onChange: () => void) => {
  provider.on("status", onChange);
  provider.on("synced", onChange);
  return () => {
    provider.off("status", onChange);
    provider.off("synced", onChange);
  };
};

const isSynchronized = (provider: LiveblocksYjsProvider) => provider.getStatus() === "synchronized";

/**
 * Settles once Liveblocks has confirmed everything this file is holding.
 *
 * Subscribed rather than polled. What matters is that the SERVER has the
 * changes, not that other browsers have applied them: the host reads a room
 * through the same service, so once it has them, a read will see them.
 */
const untilSynchronized = (provider: LiveblocksYjsProvider) =>
  new Promise<void>((resolve) => {
    if (isSynchronized(provider)) return resolve();
    const stop = watch(provider, () => {
      if (!isSynchronized(provider)) return;
      stop();
      resolve();
    });
  });

/**
 * Puts the provider down, and leaves the document as it is.
 *
 * Liveblocks' own `destroy` destroys the document too, and with it everything
 * that listens to it. But the document is the room's (`Room.doc`), which joins
 * again with the same one when a first try fails or a write lands while the
 * file opens. From then on nothing typed was kept on this computer's disk, nor
 * checked against the file.
 */
const destroyOnly = (provider: LiveblocksYjsProvider, doc: Y.Doc) => {
  doc.destroy = () => {};
  try {
    LiveblocksYjsProvider.prototype.destroy.call(provider);
  } finally {
    Reflect.deleteProperty(doc, "destroy"); // back to the class's own
  }
};

/**
 * Rooms on Liveblocks, each joined with a token the backend issues for it.
 *
 * `token` asks the backend for one room's token (it decides who may enter
 * which room); the room's name is the entry's id.
 */
export const liveblocks = ({ token }: { token: (room: string) => Promise<{ token: string }> }): Enter => {
  const client = createClient({
    authEndpoint: async (room) => {
      if (!room) return { token: "invalid" };
      try {
        return await token(room);
      } catch {
        throw new Error("Unable to fetch a collaboration token");
      }
    },
  });
  return (entry, doc) => {
    const session = client.enterRoom(entry);
    const provider = new LiveblocksYjsProvider(session.room, doc);
    return {
      provider: Object.assign(provider, {
        ahead: () => provider.getStatus() === "synchronizing",
        waitForHandOver: () => untilSynchronized(provider),
        watch: (onChange: () => void) => watch(provider, onChange),
        destroy: () => destroyOnly(provider, doc),
      }),
      leave: () => session.leave(),
    };
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// from the build. Liveblocks' own client runs in them, against a stand-in for
// its server: see `liveblocks.harness.ts`.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { confirmsOneOfTwo, joinsAgain, losesTheConnection } from "./liveblocks.harness";

declare namespace destroyOnly {
  /** The document goes on telling who listens to it, and joins again with what was typed in between. */
  export type JoinedAgain = Expect<
    Invoke<typeof joinsAgain, []>,
    "=",
    { heard: ["before", "between", "after"]; theServiceHas: "before, between, after" }
  >;
}

declare namespace watch {
  /** A file is told that the service has all of it, though another file's typing is still on its way. */
  export type OneOfTwo = Expect<
    Invoke<typeof confirmsOneOfTwo, []>,
    "=",
    { first: { told: true; handedOver: true; ahead: false }; second: { handedOver: false; ahead: true } }
  >;
  /** A room is told when its connection goes, and is not synced from then on. */
  export type ConnectionLost = Expect<Invoke<typeof losesTheConnection, []>, "=", { told: true; synced: false }>;
}
