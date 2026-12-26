/**
 * THE ONE PLACE LIVEBLOCKS IS NAMED: its client and its Yjs provider, turned
 * into the `Enter` a room asks for (`room-types.ts`).
 *
 * Nothing else in the app knows which service carries the documents. A room
 * needs a Yjs provider that says when it is synced, and, for other people's
 * carets in code and cursors on the whiteboard, a Yjs awareness. Any provider
 * is a drop-in replacement: `ysweet.ts` and `local.ts` beside this one are
 * two, and Hocuspocus or y-websocket would be others.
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
      provider: Object.assign(provider, { destroy: () => destroyOnly(provider, doc) }),
      leave: () => session.leave(),
    };
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// from the build. Liveblocks' own client runs in them, against a stand-in for
// its server: see `liveblocks.harness.ts`.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  joinsAgain,
  losesTheConnection,
} from "./liveblocks.harness";

declare namespace destroyOnly {
  /** The document goes on telling who listens to it, and joins again with what was typed in between. */
  export type JoinedAgain = Expect<
    Invoke<typeof joinsAgain, []>,
    "=",
    { heard: ["before", "between", "after"]; theServiceHas: "before, between, after" }
  >;
}

declare namespace liveblocks {
  /** A room is not synced from the moment its connection goes. */
  export type ConnectionLost = Expect<Invoke<typeof losesTheConnection, []>, "=", { before: true; after: false }>;
}
