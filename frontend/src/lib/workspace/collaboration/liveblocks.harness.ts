/** What `liveblocks.ts`'s tests call. Imported by it as a type only. */
import { createHash } from "node:crypto";

import { vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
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
          // To everybody in the room, whoever sent it: that is how it is confirmed.
          for (const socket of service.sockets) if (socket.room === this.room) socket.#sayDocument(decode(message.update), null);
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
  visit: (
    enter: ReturnType<typeof liveblocks>,
    service: ReturnType<typeof serve>["service"],
    another: () => ReturnType<typeof liveblocks>,
  ) => Promise<T>,
): Promise<T> => {
  const { service, Socket } = serve();
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const another = () => liveblocks({ token: async () => ({ token: accessToken() }) });
  try {
    return await visit(another(), service, another);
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

/** One key pressed: what is said of it at once, and once the service has it. */
export const pressesAKey = () =>
  visiting(async (enter) => {
    const doc = new Y.Doc();
    const { provider } = enter("E-1", doc);
    await passes(2_000);
    const told: boolean[] = [];
    provider.watch(() => told.push(provider.ahead()));
    let handedOver = false;
    type(doc, "a");
    const atOnce = provider.ahead();
    void provider.waitForHandOver().then(() => (handedOver = true));
    await Promise.resolve(); // for `then`, and too soon for any answer
    const handedOverAtOnce = handedOver;
    await passes(150);
    return { atOnce, handedOverAtOnce, handedOver, told };
  });

/**
 * Somebody types a key every 120 ms for six seconds, and never stops for as
 * long as the provider waits before it looks. How many of 50 looks found the
 * typist's file, and another's who only watches, handed over.
 */
export const typesWithoutStopping = () =>
  visiting(async (enter, _service, another) => {
    const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
    const typist = enter("E-1", mine).provider;
    const reader = another()("E-1", theirs).provider;
    await passes(2_000);
    const handedOver = { typist: 0, reader: 0 };
    for (let key = 0; key < 50; key += 1) {
      type(mine, "x");
      await passes(119);
      if (!typist.ahead()) handedOver.typist += 1;
      if (!reader.ahead()) handedOver.reader += 1;
      await passes(1);
    }
    return { ...handedOver, theReaderHas: theirs.getText(CONTENT).length };
  });

/** This computer's own copy is read into the document after its room was joined: the disk was slow. */
export const readsItsCopyLate = () =>
  visiting(async (enter, service) => {
    const doc = new Y.Doc();
    const { provider } = enter("E-1", doc);
    await passes(2_000);
    const copy = new Y.Doc();
    type(copy, "typed yesterday");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy), Object.create(IndexeddbPersistence.prototype));
    await passes(2_000);
    return { theServiceHas: service.docs.get("E-1")!.getText(CONTENT).toString(), ahead: provider.ahead() };
  });

/** A document that holds more than the room does joins it: is that said to be handed over before it is? */
export const joinsWithTyping = () =>
  visiting(async (enter, service) => {
    const doc = new Y.Doc();
    type(doc, "typed offline");
    const { provider } = enter("E-1", doc);
    let atTheJoin: boolean | undefined;
    provider.once("synced", () => (atTheJoin = provider.ahead()));
    await passes(2_000);
    return { atTheJoin, ahead: provider.ahead(), theServiceHas: service.docs.get("E-1")!.getText(CONTENT).toString() };
  });

/** Typing that the service never confirmed, and the provider put down: whoever waited is let go. */
export const isPutDownWaiting = () =>
  visiting(async (enter, service) => {
    const doc = new Y.Doc();
    const { provider } = enter("E-1", doc);
    await passes(2_000);
    service.slow.set("E-1", []);
    type(doc, "typed");
    let outcome = "waiting";
    void provider.waitForHandOver().then(() => (outcome = "let go"));
    await passes(1_000);
    const before = outcome;
    provider.destroy();
    await passes(10);
    return { before, after: outcome };
  });
