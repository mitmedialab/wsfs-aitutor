/**
 * Rooms on a Y-Sweet server (`COLLABORATION=y-sweet`): open source, one
 * binary or one container, and what a deployment that wants live
 * collaboration without a hosted service runs. See `COLLABORATION.md`.
 *
 * The backend issues each room's client token (`GET /collaboration/token`),
 * and decides who may have one; the browser then talks to Y-Sweet directly.
 * Y-Sweet acknowledges every update it has persisted, which is exactly the
 * `ahead` a room needs: `hasLocalChanges`, and `local-changes` when it flips.
 */
import { createYjsProvider, type YSweetProvider } from "@y-sweet/client";

import type { Enter, Provider } from "../room.svelte";

/** What `@y-sweet/client` connects with, as the backend passes it through. */
export type ClientToken = Parameters<typeof createYjsProvider>[2] extends infer Endpoint
  ? Endpoint extends () => Promise<infer Token>
    ? Token
    : never
  : never;

const LOCAL_CHANGES = "local-changes";
const CONNECTION_STATUS = "connection-status";

/**
 * Leave the room, once the service has everything typed here.
 *
 * The client connects again whenever its socket closes, `destroy` and
 * `disconnect` included, so every file closed stayed connected until the page
 * was. It is stopped from that here, but not before the service has answered
 * for all of it: a file closed while the service is away connects once more
 * when it is back, and that is how its last words reach the room.
 */
const leave = (sweet: YSweetProvider) => {
  const leaveOnceDone = () => {
    if (sweet.status !== "connected" || sweet.hasLocalChanges) return;
    sweet.off(LOCAL_CHANGES, leaveOnceDone);
    sweet.off(CONNECTION_STATUS, leaveOnceDone);
    sweet.connect = async () => {};
    sweet.disconnect();
  };
  sweet.on(LOCAL_CHANGES, leaveOnceDone);
  sweet.on(CONNECTION_STATUS, leaveOnceDone);
  leaveOnceDone();
  sweet.destroy();
};

const wrapProvider = (sweet: YSweetProvider): Provider => ({
  get synced() {
    return sweet.status === "connected";
  },
  once: (_event, handler) => {
    // Y-Sweet says `synced` with false as well as true (a lost connection),
    // and a room waits only for the true one.
    const listener = (synced: boolean) => {
      if (!synced) return;
      sweet.off("synced", listener);
      handler();
    };
    sweet.on("synced", listener);
  },
  watch: (onChange) => {
    sweet.on(LOCAL_CHANGES, onChange);
    sweet.on(CONNECTION_STATUS, onChange);
    return () => {
      sweet.off(LOCAL_CHANGES, onChange);
      sweet.off(CONNECTION_STATUS, onChange);
    };
  },
  ahead: () => sweet.hasLocalChanges,
  waitForHandOver: () =>
    new Promise<void>((resolve) => {
      if (!sweet.hasLocalChanges) return resolve();
      const listener = (has: boolean) => {
        if (has) return;
        sweet.off(LOCAL_CHANGES, listener);
        resolve();
      };
      sweet.on(LOCAL_CHANGES, listener);
    }),
  destroy: () => leave(sweet),
  awareness: sweet.awareness,
});

/**
 * Rooms on Y-Sweet, each joined with a client token the backend issues.
 *
 * NO DEBUGGER LINK: by default the client logs a link to Y-Sweet's hosted
 * debugger with the client token in it, and a token is not something to hand
 * to another site.
 *
 * WHERE THE TOKEN SAYS. Y-Sweet may know a room by another name than its
 * entry's id: one it could no longer read goes on in a new room (the
 * backend's `ysweet.py`), and a tab open all along follows with its next
 * token. The client refuses a token for a name it didn't ask for, and ends
 * the address with the name it did, so it is told the one, and the other is
 * put in the address.
 */
export const ysweet =
  ({ token }: { token: (room: string) => Promise<ClientToken> }): Enter =>
  (entry, doc) => {
    let name = entry;
    const askForToken = async () => {
      const given = await token(entry);
      name = given.docId;
      return { ...given, docId: entry };
    };
    const sweet = createYjsProvider(doc, entry, askForToken, {
      showDebuggerLink: false,
      WebSocketPolyfill: class extends WebSocket {
        constructor(address: string | URL) {
          const url = new URL(address);
          url.pathname = url.pathname.replace(/[^/]+$/, name);
          super(url);
        }
      },
    });
    return { provider: wrapProvider(sweet), leave: () => {} };
  };

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// from the build.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { goesWhereItsTokenSays, leaves } from "./ysweet.harness";

declare namespace ysweet {
  export type ByItsFile = Expect<Invoke<typeof goesWhereItsTokenSays, ["E-1"]>, "=", ["/d/E-1/ws/E-1"]>;
  /** A tab that was open all along goes to the new room with its next token. */
  export type Otherwise = Expect<
    Invoke<typeof goesWhereItsTokenSays, ["E-1-0a1b2c3d"]>,
    "=",
    ["/d/E-1/ws/E-1", "/d/E-1-0a1b2c3d/ws/E-1-0a1b2c3d"]
  >;
}

declare namespace leave {
  /** A file closed with everything on the service leaves nothing connected behind it. */
  export type WithAllConfirmed = Expect<
    Invoke<typeof leaves, ["while it answers"]>,
    "=",
    { connections: 1; stillOpen: 0; theServiceHas: "typed" }
  >;
  /** One closed while the service is away connects once more when it is back, hands over what was typed, and then leaves. */
  export type WhileItIsAway = Expect<
    Invoke<typeof leaves, ["while it is away"]>,
    "=",
    { connections: 2; stillOpen: 0; theServiceHas: "typed, and last" }
  >;
}
