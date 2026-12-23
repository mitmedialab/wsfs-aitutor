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
import { sha256 } from "@noble/hashes/sha2.js";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

import type { Enter } from "../room.svelte";

type LiveblocksRoom = ReturnType<ReturnType<typeof createClient>["enterRoom"]>["room"];

const encode = (bytes: Uint8Array) => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

/** What Liveblocks says of its document with every change to it, worked out for this one. */
const hashOf = (doc: Y.Doc) => encode(sha256(Y.encodeSnapshot(Y.snapshot(doc))));

/**
 * What this file holds that Liveblocks has yet to confirm.
 *
 * NOT THE PROVIDER'S OWN `getStatus`. It compares the same two hashes, but
 * works out this document's 200 ms after the last change to it, by anybody.
 * So for that long after a key it says that the service has everything, and a
 * tab closed then handed nothing over. And while anybody goes on typing it
 * says that the service has not, for everybody in the file. The editor's own
 * saves go out all the same, but whatever waits for the hand-over (`Room.store`,
 * a rejoin) waited until they all paused, and nobody who had the file open
 * stored what it lacked (`RoomStore`). (Measured on Liveblocks: a key every
 * 120 ms, and 99% of the time was "synchronizing".)
 *
 * The service sends each change to everybody in the room, whoever made it,
 * and with it the hash of its document. A change of this document's own is
 * confirmed by the first of those that is this document's hash too. Only this
 * document's own changes make it wait: the others' are the service's already.
 */
const trackHandOver = (room: LiveblocksRoom, doc: Y.Doc) => {
  // Heard before the provider hears it, which on joining says "synced" in between.
  let serviceHash: string | undefined;
  const stops = [
    room.events.ydoc.subscribe((message) => {
      if ("remoteSnapshotHash" in message && message.guid === undefined) serviceHash = message.remoteSnapshotHash;
    }),
  ];
  const provider = new LiveblocksYjsProvider(room, doc);

  let isAhead = false;
  let isPutDown = false;
  const watchers = new Set<() => void>();
  const tell = () => [...watchers].forEach((watcher) => watcher());
  const say = (ahead: boolean) => {
    if (isAhead === ahead) return;
    isAhead = ahead;
    tell();
  };
  const compare = () => say(serviceHash !== hashOf(doc));

  const noteUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === "backend") return; // what the provider says for the service's
    // The provider takes what y-indexeddb reads for its own copy and does not
    // send it. It is `persist`'s, which gives up waiting for a slow disk.
    if (origin instanceof IndexeddbPersistence && provider.synced && room.getSelf()?.canWrite) room.updateYDoc(encode(update));
    say(true);
  };
  doc.on("update", noteUpdate);

  const noteSynced = () => {
    if (provider.synced) compare();
    tell();
  };
  provider.on("synced", noteSynced);
  stops.push(
    () => doc.off("update", noteUpdate),
    () => provider.off("synced", noteSynced),
    // After the provider has put the change in the document.
    room.events.ydoc.subscribe((message) => {
      if (isAhead && "remoteSnapshotHash" in message) compare();
    }),
  );

  const isHandedOver = () => isPutDown || (serviceHash !== undefined && !isAhead);
  /** Told whenever something changes that a room asks this provider about. */
  const watch = (onChange: () => void) => {
    watchers.add(onChange);
    return () => void watchers.delete(onChange);
  };
  return {
    provider,
    ahead: () => isAhead,
    watch,
    /**
     * Settles once Liveblocks has confirmed everything this file is holding.
     *
     * What matters is that the SERVER has the changes, not that other browsers
     * have applied them: the host reads a room through the same service, so
     * once it has them, a read will see them.
     */
    waitForHandOver: () =>
      new Promise<void>((resolve) => {
        if (isHandedOver()) return resolve();
        const stop = watch(() => {
          if (!isHandedOver()) return;
          stop();
          resolve();
        });
      }),
    /** With the provider: whoever waits is let go, and finds the room detached. */
    stop: () => {
      stops.forEach((stop) => stop());
      isPutDown = true;
      tell();
      watchers.clear();
    },
  };
};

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
    const { provider, stop, ...handOver } = trackHandOver(session.room, doc);
    return {
      provider: Object.assign(provider, handOver, {
        destroy: () => {
          stop();
          destroyOnly(provider, doc);
        },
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
import type {
  confirmsOneOfTwo,
  isPutDownWaiting,
  joinsAgain,
  joinsWithTyping,
  losesTheConnection,
  pressesAKey,
  readsItsCopyLate,
  typesWithoutStopping,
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
  /** A file is told that the service has all of it, though another file's typing is still on its way. */
  export type OneOfTwo = Expect<
    Invoke<typeof confirmsOneOfTwo, []>,
    "=",
    { first: { told: true; handedOver: true; ahead: false }; second: { handedOver: false; ahead: true } }
  >;
  /** A room is told when its connection goes, and is not synced from then on. */
  export type ConnectionLost = Expect<Invoke<typeof losesTheConnection, []>, "=", { told: true; synced: false }>;
}

declare namespace trackHandOver {
  /** A key is on its way from the moment it is pressed, and confirmed as soon as the service has it. */
  export type OneKey = Expect<
    Invoke<typeof pressesAKey, []>,
    "=",
    { atOnce: true; handedOverAtOnce: false; handedOver: true; told: [true, false] }
  >;
  /** A file is handed over between two keys, and always for who only watches: nothing waits for people to pause. */
  export type SteadyTyping = Expect<
    Invoke<typeof typesWithoutStopping, []>,
    "=",
    { typist: 50; reader: 50; theReaderHas: 50 }
  >;
  /** What this computer kept reaches the service, though it was read after the room was joined. */
  export type LateCopy = Expect<Invoke<typeof readsItsCopyLate, []>, "=", { theServiceHas: "typed yesterday"; ahead: false }>;
  /** Typing done offline is not said to be with the service before it is. */
  export type JoinedAhead = Expect<
    Invoke<typeof joinsWithTyping, []>,
    "=",
    { atTheJoin: true; ahead: false; theServiceHas: "typed offline" }
  >;
  /** Nobody is left waiting for a room that was put down. */
  export type PutDown = Expect<Invoke<typeof isPutDownWaiting, []>, "=", { before: "waiting"; after: "let go" }>;
}
