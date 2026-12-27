/**
 * Rooms on this deployment's own Hocuspocus server (`hocuspocus/`), which has
 * every open file's document: it merges what people type and sends it on.
 *
 * All of a workspace's files go through one connection, which is there for as long
 * as any of them is joined. For each the backend is asked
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
  /** How many files are joined through it. */
  let joined = 0;

  return (room, document, isOver) => {
    socket ??= new HocuspocusProviderWebsocket({ url, messageReconnectTimeout: SILENCE_MS, maxDelay: LONGEST_WAIT_MS });
    joined += 1;
    let wait = 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** It isn't let in by itself again on a connection that is up. */
    const askAgain = (reason = "") => {
      if (OVER.has(reason)) return isOver();
      clearTimeout(timer);
      timer = setTimeout(() => void provider.authenticate(), jitter(wait));
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    };

    /**
     * The provider takes this person out of the file as the page goes. A page that
     * the browser kept, and that is come back to, puts them back. Listened for
     * before the provider does, or there is nothing left to remember.
     */
    let presence: Record<string, unknown> | null | undefined;
    const rememberPresence = () => void (presence = provider.awareness?.getLocalState());
    const restorePresence = (event: PageTransitionEvent) => {
      if (event.persisted && presence) provider.awareness?.setLocalState(presence);
    };
    window.addEventListener("pagehide", rememberPresence);
    window.addEventListener("pageshow", restorePresence);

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
      /**
       * Somebody who may only read has nothing of their own to hand over. What
       * reaches them from the backend is sent on all the same, and never
       * acknowledged, so it isn't counted. (The scope is told anew each time one
       * is let in.)
       *
       * It can be true a moment early, when a page asked twice to be let in. Nothing
       * is lost by that: each save's update is at the backend, and Hocuspocus takes
       * it in at its next store or sweep.
       */
      get hasAll() {
        const isAllSent = provider.authorizedScope === "readonly" || !provider.hasUnsyncedChanges;
        return provider.isAuthenticated && provider.synced && isAllSent;
      },
      awareness: provider.awareness,
      destroy: () => {
        clearTimeout(timer);
        window.removeEventListener("pagehide", rememberPresence);
        window.removeEventListener("pageshow", restorePresence);
        provider.destroy();
        joined -= 1;
        if (joined > 0) return;
        // Or it would go on connecting for as long as the page is open.
        socket?.destroy();
        socket = undefined;
      },
    };
  };
};
