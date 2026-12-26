/**
 * Rooms on a Y-Sweet server (`COLLABORATION=y-sweet`): open source, one
 * binary or one container, and what a deployment that wants live
 * collaboration without a hosted service runs. See `COLLABORATION.md`.
 *
 * The backend issues each room's client token (`GET /collaboration/token`),
 * and decides who may have one; the browser then talks to Y-Sweet directly.
 */
import { createYjsProvider, type YSweetProvider } from "@y-sweet/client";

import type { Enter, Provider } from "../room.svelte";

/** What `@y-sweet/client` connects with, as the backend passes it through. */
export type ClientToken = Parameters<typeof createYjsProvider>[2] extends infer Endpoint
  ? Endpoint extends () => Promise<infer Token>
    ? Token
    : never
  : never;

const wrapProvider = (sweet: YSweetProvider): Provider => ({
  get synced() {
    return sweet.status === "connected";
  },
  destroy: () => {
    // It connects again whenever its socket closes, these two included, and
    // goes on trying if it was: every file closed would stay connected until
    // the page was. Told that it has, it stops.
    Object.assign(sweet, { connect: async () => {}, attemptToConnect: async () => true });
    sweet.disconnect();
    sweet.destroy();
  },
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
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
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

declare namespace wrapProvider {
  /** A file closed leaves nothing connected behind it, whether the service answers or is away. */
  export type Left = Table<
    typeof leaves,
    [
      [args: ["while it answers"], expected: { stillOpen: 0; connectsAgain: false }],
      [args: ["while it is away"], expected: { stillOpen: 0; connectsAgain: false }],
    ]
  >;
}
