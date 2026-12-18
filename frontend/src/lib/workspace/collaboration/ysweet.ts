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
  destroy: () => sweet.destroy(),
  awareness: sweet.awareness,
});

/**
 * Rooms on Y-Sweet, each joined with a client token the backend issues.
 *
 * NO DEBUGGER LINK: by default the client logs a link to Y-Sweet's hosted
 * debugger with the client token in it, and a token is not something to hand
 * to another site.
 */
export const ysweet =
  ({ token }: { token: (room: string) => Promise<ClientToken> }): Enter =>
  (entry, doc) => {
    const sweet = createYjsProvider(doc, entry, () => token(entry), {
      showDebuggerLink: false,
    });
    return { provider: wrapProvider(sweet), leave: () => {} };
  };
