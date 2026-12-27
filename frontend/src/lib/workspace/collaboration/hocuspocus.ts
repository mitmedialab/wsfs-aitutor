/**
 * Rooms on this deployment's own Hocuspocus server (`hocuspocus/`), which has
 * every open file's document: it merges what people type and sends it on.
 *
 * All of a page's files go through one connection. For each the backend is asked
 * for a token (`GET /collaboration/token`), and decides who may have one.
 */
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";

import { jitter } from "../../wsfs/loop";
import type { Enter } from "../room.svelte";

/**
 * How long a connection may say nothing before it is made again, in ms. Where
 * nobody types, all that is heard is this page's own presence, which it renews
 * every 15 s and the server sends back: so well over that.
 */
const SILENCE_MS = 30_000;
/** The most that is left between two tries, in ms: at connecting, and at being let in. */
const LONGEST_WAIT_MS = 15_000;

/** What the server says to a page whose file has another document now, or is no text any more (`hocuspocus/`). */
const OVER = new Set(["other-document", "not-text", "document-over"]);

export const hocuspocus = ({ url, token }: { url: string; token: (room: string) => Promise<string> }): Enter => {
  let socket: HocuspocusProviderWebsocket | undefined;

  return (room, document, isOver) => {
    socket ??= new HocuspocusProviderWebsocket({ url, messageReconnectTimeout: SILENCE_MS, maxDelay: LONGEST_WAIT_MS });
    let wait = 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** It isn't let in by itself again on a connection that is up. */
    const askAgain = (reason = "") => {
      if (OVER.has(reason)) return isOver();
      clearTimeout(timer);
      timer = setTimeout(() => void provider.authenticate(), jitter(wait));
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    };

    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: room,
      document,
      token: () => token(room),
      // A new connection: the provider asks to be let in by itself, and must not be made to ask twice.
      onOpen: () => clearTimeout(timer),
      onAuthenticated: () => void (wait = 1_000),
      onAuthenticationFailed: ({ reason }) => askAgain(reason),
      onClose: ({ event }) => askAgain(event.reason),
    });
    provider.attach();

    return {
      get synced() {
        return provider.isAuthenticated && provider.synced;
      },
      get hasAll() {
        return provider.isAuthenticated && provider.synced && !provider.hasUnsyncedChanges;
      },
      awareness: provider.awareness,
      destroy: () => {
        clearTimeout(timer);
        provider.destroy();
      },
    };
  };
};
