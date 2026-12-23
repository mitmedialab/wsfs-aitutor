/** What `ysweet.ts`'s tests call. Imported by it as a type only. */
import { vi } from "vitest";
import * as Y from "yjs";

import { ysweet, type ClientToken } from "./ysweet";

const tokenFor = (name: string) =>
  ({ docId: name, url: `ws://sweet.test/d/${name}/ws`, baseUrl: `http://sweet.test/d/${name}` }) as ClientToken;

/**
 * Where a tab goes for the room `E-1` while nobody there answers: the first
 * token names it by its own id, and each one after by `later`.
 */
export const goesWhereItsTokenSays = async (later: string) => {
  const asked: string[] = [];
  class Refusing extends EventTarget {
    static readonly OPEN = 1;
    readyState = 3;
    onerror?: () => void;
    constructor(url: string | URL) {
      super();
      asked.push(new URL(url).pathname);
      setTimeout(() => this.onerror?.());
    }
    close() {}
    send() {}
  }
  vi.stubGlobal("WebSocket", Refusing);
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let tokens = 0;
    const token = async () => tokenFor(tokens++ === 0 ? "E-1" : later);
    const { provider } = ysweet({ token })("E-1", new Y.Doc());
    for (let waited = 0; waited < 60 && tokens < 3; waited++) await vi.advanceTimersByTimeAsync(1_000);
    provider.destroy();
    return [...new Set(asked)];
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
};

/** Y-Sweet, as much of it as a tab leaving a room needs. Its messages here are short enough for lengths of one byte. */
const serve = () => {
  const doc = new Y.Doc();
  const service = { doc, isAway: false, opened: [] as Socket[] };
  const SYNC = 0;
  const STATUS = 102;
  const [ASKS_FOR_THE_REST, GIVES_THE_REST, UPDATE] = [0, 1, 2];

  class Socket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: Uint8Array }) => void;
    onclose?: () => void;
    onerror?: () => void;

    constructor(_url: string | URL) {
      super();
      const isAway = service.isAway;
      if (!isAway) service.opened.push(this);
      setTimeout(() => {
        if (isAway) {
          this.readyState = 3;
          return this.onerror?.();
        }
        this.readyState = 1;
        // As Y-Sweet does: asked for what it lacks before anything it asks is answered.
        const state = Y.encodeStateVector(doc);
        this.#answer([SYNC, ASKS_FOR_THE_REST, state.length, ...state]);
        this.onopen?.();
      });
    }

    #answer(bytes: number[]) {
      setTimeout(() => this.readyState === 1 && this.onmessage?.({ data: Uint8Array.from(bytes) }));
    }

    send(message: Uint8Array) {
      const [type, kind, , ...rest] = message;
      if (type === STATUS) return this.#answer([...message]);
      if (type !== SYNC) return;
      if (kind === GIVES_THE_REST || kind === UPDATE) return Y.applyUpdate(doc, Uint8Array.from(rest));
      const missing = Y.encodeStateAsUpdate(doc, Uint8Array.from(rest));
      this.#answer([SYNC, GIVES_THE_REST, missing.length, ...missing]);
    }

    close() {
      if (this.readyState > 1) return;
      this.readyState = 2;
      setTimeout(() => ((this.readyState = 3), this.onclose?.()));
    }
  }
  return { service, Socket };
};

/**
 * A file closed with the service there, or closed with something just typed
 * while it is away for ten seconds; and what is left of it two minutes later.
 */
export const leaves = async (when: "while it answers" | "while it is away") => {
  const { service, Socket } = serve();
  vi.stubGlobal("WebSocket", Socket);
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const doc = new Y.Doc();
    const { provider } = ysweet({ token: async () => tokenFor("E-1") })("E-1", doc);
    doc.getText("text").insert(0, "typed");
    await vi.advanceTimersByTimeAsync(1_000);
    if (when === "while it is away") {
      service.isAway = true;
      service.opened[0]!.close();
      doc.getText("text").insert(5, ", and last");
      await vi.advanceTimersByTimeAsync(1_000);
    }
    provider.destroy();
    doc.destroy();
    await vi.advanceTimersByTimeAsync(10_000);
    service.isAway = false;
    await vi.advanceTimersByTimeAsync(120_000);
    return {
      connections: service.opened.length,
      stillOpen: service.opened.filter(({ readyState }) => readyState < 2).length,
      theServiceHas: service.doc.getText("text").toString(),
    };
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
};
