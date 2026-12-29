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

/** How soon a reader's page asks again whether the server has all that is on it, in ms. */
const READER_ASKS_MS = 2_000;

/** What the server says to a page whose file has another document now, or is no text any more (`hocuspocus/`). */
const OVER = new Set(["other-document", "not-text", "document-over"]);

/** Which version Hocuspocus says that the document has all of, in a message of its own (`{"includes": "<version>"}`). */
export const readIncluded = (payload: string): string | undefined => {
  try {
    const { includes } = JSON.parse(payload) as { includes?: unknown };
    return typeof includes === "string" ? includes : undefined;
  } catch {
    return undefined;
  }
};

export const hocuspocus = ({ url, token }: { url: string; token: (room: string) => Promise<string> }): Enter => {
  let socket: HocuspocusProviderWebsocket | undefined;
  /** How many files are joined through it. */
  let joined = 0;

  return (room, document, told) => {
    socket ??= new HocuspocusProviderWebsocket({ url, messageReconnectTimeout: SILENCE_MS, maxDelay: LONGEST_WAIT_MS });
    joined += 1;
    let wait = 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** It isn't let in by itself again on a connection that is up. */
    const askAgain = (reason = "") => {
      if (OVER.has(reason)) return told.over();
      clearTimeout(timer);
      // Nothing went wrong: every token runs out, and the next is there for the asking.
      if (reason === "token-expired") return void provider.authenticate();
      timer = setTimeout(() => void provider.authenticate(), jitter(wait));
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    };

    /**
     * Nothing that somebody who may only read sends is taken in or acknowledged,
     * though the server may have it by another way. What it does answer is a whole
     * exchange, if it lacks nothing. So for as long as it hasn't said so, it is asked.
     */
    let asking: ReturnType<typeof setTimeout> | undefined;
    const askForReader = () => {
      clearTimeout(asking);
      if (provider.authorizedScope !== "readonly" || !provider.isAuthenticated || !provider.hasUnsyncedChanges) return;
      provider.forceSync();
      asking = setTimeout(askForReader, READER_ASKS_MS);
    };
    const noteUpdate = (_: Uint8Array, origin: unknown) => {
      if (origin !== provider) askForReader();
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
      onAuthenticated: () => {
        wait = 1_000;
        clearTimeout(asking);
        // By then it has answered, if all is well.
        asking = setTimeout(askForReader, READER_ASKS_MS);
      },
      onAuthenticationFailed: ({ reason }) => askAgain(reason),
      onClose: ({ event }) => askAgain(event.reason),
      // Sent after the updates that bring what it says, on the same connection, which keeps their order.
      onStateless: ({ payload }) => {
        const version = readIncluded(payload);
        if (version !== undefined) told.includes(version);
      },
    });
    // After the provider's own listener, which counts the update as not acknowledged.
    document.on("update", noteUpdate);
    provider.attach();

    return {
      get synced() {
        return provider.isAuthenticated && provider.synced;
      },
      /**
       * It can be true a moment early, when a page asked twice to be let in. Nothing
       * is lost by that: each save's update is at the backend, and Hocuspocus takes
       * it in at its next store or sweep.
       */
      get hasAll() {
        return provider.isAuthenticated && provider.synced && !provider.hasUnsyncedChanges;
      },
      awareness: provider.awareness,
      destroy: () => {
        clearTimeout(timer);
        clearTimeout(asking);
        document.off("update", noteUpdate);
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

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace readIncluded {
  /** The message as `hocuspocus/` sends it, and nothing else that might come that way. */
  export type AsSent = Table<
    typeof readIncluded,
    [
      [args: ['{"includes":"01900000-0000-7000-8000-000000000001"}'], result: "01900000-0000-7000-8000-000000000001"],
      [args: ['{"includes":null}'], result: undefined],
      [args: ["{}"], result: undefined],
      [args: ["not ours"], result: undefined],
    ]
  >;
}
