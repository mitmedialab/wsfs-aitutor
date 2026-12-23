/** What `liveblocks.ts`'s tests call. Imported by it as a type only. */
import { createHash } from "node:crypto";

import { vi } from "vitest";
import * as Y from "yjs";

import { liveblocks } from "./liveblocks";

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const decode = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));

/** As Liveblocks' client takes one apart: only its middle part is read. */
const accessToken = () => {
  const now = Math.floor(Date.now() / 1000);
  const payload = { k: "acc", pid: "project", uid: "someone", perms: {}, mcpr: 10, iat: now, exp: now + 3600 };
  return `head.${Buffer.from(JSON.stringify(payload)).toString("base64")}.signature`;
};

/** Liveblocks' server, as much of it as its client needs to join a room and sync a document. */
const serve = () => {
  const [ROOM_STATE, DOCUMENT] = [104, 300]; // to the browser
  const [ASKS_FOR_THE_REST, UPDATE] = [300, 301]; // from it
  const docs = new Map<string, Y.Doc>();
  /** `slow`: the rooms that answer nothing yet, with what each was sent. */
  const service = {
    docs,
    sockets: [] as Socket[],
    slow: new Map<string, string[]>(),
    answer(room: string) {
      const waiting = service.slow.get(room) ?? [];
      service.slow.delete(room);
      for (const data of waiting) service.sockets.find((socket) => socket.room === room)!.send(data);
    },
  };

  class Socket extends EventTarget {
    readyState = 0;
    readonly room: string;
    readonly doc: Y.Doc;
    constructor(url: string) {
      super();
      this.room = new URL(url).searchParams.get("roomId")!;
      this.doc = docs.get(this.room) ?? new Y.Doc();
      docs.set(this.room, this.doc);
      service.sockets.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        this.#say({ type: ROOM_STATE, actor: 1, nonce: "n", scopes: ["room:write"], users: {}, meta: {} });
      });
    }

    #say(message: object) {
      const data = JSON.stringify(message);
      setTimeout(() => this.readyState === 1 && this.dispatchEvent(new MessageEvent("message", { data })));
    }

    #sayDocument(update: Uint8Array, stateVector: string | null) {
      const snapshot = Y.encodeSnapshot(Y.snapshot(this.doc));
      const remoteSnapshotHash = createHash("sha256").update(snapshot).digest("base64");
      this.#say({ type: DOCUMENT, update: encode(update), stateVector, isSync: true, remoteSnapshotHash });
    }

    send(data: string) {
      if (data === "ping") return void setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: "pong" })));
      if (service.slow.has(this.room)) return void service.slow.get(this.room)!.push(data);
      for (const message of [JSON.parse(data)].flat()) {
        if (message.type === ASKS_FOR_THE_REST) {
          const missing = Y.encodeStateAsUpdate(this.doc, decode(message.vector));
          this.#sayDocument(missing, encode(Y.encodeStateVector(this.doc)));
        } else if (message.type === UPDATE) {
          Y.applyUpdate(this.doc, decode(message.update));
          this.#sayDocument(decode(message.update), null);
        }
      }
    }

    close() {
      this.drop();
    }

    drop() {
      if (this.readyState > 1) return;
      this.readyState = 3;
      setTimeout(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 })));
    }
  }
  return { service, Socket };
};

/** Run `visit` with the service there and time standing still but for what it asks. */
const visiting = async <T>(
  visit: (enter: ReturnType<typeof liveblocks>, service: ReturnType<typeof serve>["service"]) => Promise<T>,
): Promise<T> => {
  const { service, Socket } = serve();
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    return await visit(liveblocks({ token: async () => ({ token: accessToken() }) }), service);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
};

const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const CONTENT = "text";
const type = (doc: Y.Doc, words: string) => doc.getText(CONTENT).insert(doc.getText(CONTENT).length, words);

/** A room left and joined again with one document, typed into before, between and after. */
export const joinsAgain = () =>
  visiting(async (enter, service) => {
    const doc = new Y.Doc();
    const heard = new Set<string>();
    let when = "before";
    doc.on("update", () => heard.add(when));
    const first = enter("E-1", doc);
    type(doc, "before");
    await passes(2_000);
    first.provider.destroy();
    first.leave();
    when = "between";
    type(doc, ", between");
    const second = enter("E-1", doc);
    await passes(2_000);
    when = "after";
    type(doc, ", after");
    await passes(2_000);
    second.provider.destroy();
    second.leave();
    return { heard: [...heard], theServiceHas: service.docs.get("E-1")!.getText(CONTENT).toString() };
  });

/** Two files typed into, and the service answering for the first of them only. */
export const confirmsOneOfTwo = () =>
  visiting(async (enter, service) => {
    const [one, two] = [new Y.Doc(), new Y.Doc()];
    const first = enter("E-1", one).provider;
    const second = enter("E-2", two).provider;
    await passes(2_000);
    service.slow.set("E-1", []).set("E-2", []);
    type(one, "typed");
    type(two, "typed");
    await passes(1_000);
    const [ofFirst, ofSecond] = [{ told: false, handedOver: false }, { handedOver: false }];
    first.watch(() => (ofFirst.told = true));
    void first.waitForHandOver().then(() => (ofFirst.handedOver = true));
    void second.waitForHandOver().then(() => (ofSecond.handedOver = true));
    service.answer("E-1");
    await passes(2_000);
    return {
      first: { ...ofFirst, ahead: first.ahead() },
      second: { ...ofSecond, ahead: second.ahead() },
    };
  });

/** A file with nothing on its way, whose connection goes. */
export const losesTheConnection = () =>
  visiting(async (enter, service) => {
    const { provider } = enter("E-1", new Y.Doc());
    await passes(2_000);
    let told = false;
    provider.watch(() => (told = true));
    service.sockets.at(-1)!.drop();
    await passes(10);
    return { told, synced: provider.synced };
  });
