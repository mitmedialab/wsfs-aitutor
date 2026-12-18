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
import type { Enter } from "../room.svelte";

type LiveblocksClient = ReturnType<typeof createClient>;

const isSynchronized = (provider: LiveblocksYjsProvider) =>
  provider.getStatus() === "synchronized";

/**
 * Settles once Liveblocks has confirmed everything this client is holding.
 *
 * Subscribed rather than polled. What matters is that the SERVER has the
 * changes, not that other browsers have applied them: the host reads a room
 * through the same service, so once it has them, a read will see them.
 */
const untilSynchronized = (liveblocks: LiveblocksClient, provider: LiveblocksYjsProvider) =>
  new Promise<void>((resolve) => {
    if (isSynchronized(provider)) return resolve();
    const unsubscribe = liveblocks.events.syncStatus.subscribe(() => {
      if (!isSynchronized(provider)) return;
      unsubscribe();
      resolve();
    });
  });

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
        waitForHandOver: () => untilSynchronized(client, provider),
        watch: (onChange: () => void) => client.events.syncStatus.subscribe(onChange),
      }),
      leave: () => session.leave(),
    };
  };
};
