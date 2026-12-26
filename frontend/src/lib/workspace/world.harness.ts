/**
 * What the tests of rooms live in: pages of the app's own client and rooms, on
 * one machine or several; a backend that judges as the real one does
 * (`../wsfs/judging-server.harness.ts`) and keeps each file's document; and a
 * service that carries typing between them. Either can be away, and a page can
 * be killed. Nothing is sent anywhere, and time is the test's own (`pass`).
 *
 * A step at a time and by hand in `room.harness.ts`; at random in
 * `bad-afternoons.harness.ts`.
 */
import { onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { inMemory } from "../wsfs/bytes";
import { judgingServer } from "../wsfs/judging-server.harness";
import { createInMemoryStorage } from "../wsfs/kept";
import { connect } from "../wsfs/workspace";
import { CONTENT } from "./room-text";
import type { Room, Enter, Persist } from "./room.svelte";
import { Rooms } from "./rooms";

const TIMING = { watchdogMs: 60_000, minBackoffMs: 500, maxBackoffMs: 5_000 };

/** The timers are the test's from here on; `pass` lets time go by. */
export const takeTheClock = () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  onTestFinished(() => void vi.useRealTimers());
};
export const pass = async (ms: number) => {
  for (let gone = 0; gone < ms; gone += 250) {
    await vi.advanceTimersByTimeAsync(Math.min(250, ms - gone));
    // A digest is worked out off this thread and waits for no timer: whoever asked for one has it by now.
    for (let turn = 0; turn < 3; turn += 1) await crypto.subtle.digest("SHA-256", new Uint8Array(1));
  }
};

const copyInto = (to: Y.Doc, from: Y.Doc, origin?: unknown) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from), origin);

type Connection = { room: string; doc: Y.Doc; readonly: boolean; synced: boolean };

/** The service that carries typing: a document for each room, given to whoever is in it. `roomOfFile`: the room of a file while it has the document it has now. */
const createService = (roomOfFile: (entry: string) => string) => {
  const rooms = new Map<string, Y.Doc>();
  const connections = new Set<Connection>();
  const service = { isAway: false, joins: 0 };

  const roomOf = (room: string): Y.Doc => {
    const known = rooms.get(room);
    if (known) return known;
    const made = new Y.Doc();
    rooms.set(room, made);
    made.on("update", (update: Uint8Array, origin: unknown) => {
      for (const one of connections)
        if (one !== origin && one.room === room && one.synced) Y.applyUpdate(one.doc, update, one);
    });
    return made;
  };
  const connectAll = () => {
    for (const one of connections) {
      if (one.synced || service.isAway) continue;
      copyInto(one.doc, roomOf(one.room), one);
      if (!one.readonly) copyInto(roomOf(one.room), one.doc, one);
      one.synced = true;
    }
  };

  const enter: Enter = (room, doc, readonly) => {
    service.joins += 1;
    const one: Connection = { room, doc, readonly, synced: false };
    const send = (update: Uint8Array, origin: unknown) => {
      if (one.synced && origin !== one && !readonly) Y.applyUpdate(roomOf(room), update, one);
    };
    doc.on("update", send);
    connections.add(one);
    connectAll();
    const provider = {
      get synced() {
        return one.synced;
      },
      destroy: () => {
        doc.off("update", send);
        connections.delete(one);
      },
    };
    return { provider, leave: () => {} };
  };

  return Object.assign(service, {
    enter,
    room: (entry: string) => roomOf(roomOfFile(entry)),
    /** What the room says. */
    says: (entry: string) => roomOf(roomOfFile(entry)).getText(CONTENT).toString(),
    /** ...while the file had this document. */
    saysOf: (entry: string, document = "") => roomOf(`${entry}-${document}`).getText(CONTENT).toString(),
    /** How many are in a room, or trying to be. */
    members: () => connections.size,
    away: (isAway: boolean) => {
      service.isAway = isAway;
      if (isAway) for (const one of connections) one.synced = false;
      connectAll();
    },
    /** The room is as it was at `state`, or gone: its members' own documents bring back what they have. */
    goBack: (entry: string, state?: Uint8Array) => {
      rooms.delete(roomOfFile(entry));
      if (state) Y.applyUpdate(roomOf(roomOfFile(entry)), state);
      for (const one of connections) one.synced = false;
      connectAll();
    },
    /** A page that is killed says no goodbye. */
    drop: (doc: Y.Doc) => {
      for (const one of connections) if (one.doc === doc) connections.delete(one);
    },
  });
};

/** What one computer keeps: the outbox, the bytes, a copy of each document, and which of them each file had last. */
export const createMachine = () => ({
  disk: createInMemoryStorage(), bytes: inMemory(), copies: new Map<string, Y.Doc>(), documents: new Map<string, string>(),
});

export const createWorld = (starters: Record<string, string>) => {
  takeTheClock();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  localStorage.clear();
  onTestFinished(() => (vi.restoreAllMocks(), localStorage.clear()));

  const server = judgingServer(starters);
  const service = createService((entry) => `${entry}-${server.documentName(entry.slice("E-".length))}`);
  const backend = { isAway: false };

  /** A page of the app, with the workspace open on `machine`. */
  const openPage = async (machine = createMachine(), { by = "me", readonly = false } = {}) => {
    const me = server.client(by);
    const page = { isAlive: true };
    const { transport } = me;
    if (backend.isAway) me.online(false);
    const { outboxStore } = machine.disk;
    const workspace = connect({
      workspace: "WS-1",
      transport,
      timing: TIMING,
      bytes: { ...machine.bytes, forget: async (digests) => (page.isAlive ? machine.bytes.forget(digests) : undefined) },
      outboxStore: {
        recordChange: (change) => void (page.isAlive && outboxStore.recordChange(change)),
        recordAnswers: (answers) => void (page.isAlive && outboxStore.recordAnswers(answers)),
      },
      restoredOutbox: machine.disk.restoreOutbox(),
    });
    const persist: Persist = {
      documentOf: (entry) => machine.documents.get(entry),
      keep: (entry, document, doc) => {
        const copy = machine.copies.get(document) ?? new Y.Doc();
        machine.copies.set(document, copy);
        machine.documents.set(entry, document);
        copyInto(copy, doc);
        copyInto(doc, copy);
        const keep = (update: Uint8Array) => void (page.isAlive && Y.applyUpdate(copy, update));
        doc.on("update", keep);
        return { whenLoaded: Promise.resolve(), stop: async () => doc.off("update", keep) };
      },
    };
    const inHistory: string[] = [];
    const rooms = new Rooms(workspace, service.enter, persist, readonly, (entry) => inHistory.push(entry));

    const kill = () => {
      page.isAlive = false;
      workspace.stop();
      // It asks for nothing more. What it asked for already is done all the same.
      for (const name of Object.keys(transport)) Object.assign(transport, { [name]: () => new Promise(() => {}) });
      for (const { doc } of rooms.byEntry.values()) service.drop(doc);
    };
    onTestFinished(kill);
    await pass(250);
    if (!readonly) void workspace.recover();

    /** Opened as a person does, who first has to see it in the list. */
    const opening = async (name = "f"): Promise<Room | undefined> => {
      const entry = `E-${name}`;
      if (!workspace.entries().has(entry))
        await new Promise<void>((resolve) => {
          const stop = workspace.watch(() => workspace.entries().has(entry) && (stop(), resolve()));
        });
      return page.isAlive ? rooms.open(entry) : undefined;
    };

    return Object.assign(page, {
      client: me,
      workspace,
      rooms,
      /** The files the person was told have something in their history that is not in them. */
      inHistory,
      room: (name = "f") => rooms.get(`E-${name}`),
      says: (name = "f") => rooms.get(`E-${name}`)?.text.toString(),
      opening,
      /** Open a file: undefined if it has not opened after two seconds. */
      open: async (name = "f"): Promise<Room | undefined> => {
        const isOpen = opening(name);
        await pass(2_000);
        return Promise.race([isOpen, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]);
      },
      /** Type at the end of a file, as an editor does, which saves it unless told not to. */
      type: (text: string, { name = "f", isSaved = true, at = Infinity } = {}) => {
        const room = rooms.get(`E-${name}`)!;
        room.text.insert(Math.min(at, room.text.length), text);
        return isSaved ? room.send() : undefined;
      },
      /** The page says what is unsaved, and is gone. */
      leave: () => {
        for (const room of rooms.byEntry.values()) room.rescue();
        kill();
      },
      kill,
    });
  };

  return {
    server,
    service,
    openPage,
    file: (name = "f") => server.text(name),
    isBackendAway: () => backend.isAway,
    /** The backend goes, and with it the pages' connections; or comes back. */
    backendAway: (isAway: boolean, pages: { client: ReturnType<typeof server.client> }[]) => {
      backend.isAway = isAway;
      for (const { client } of pages) client.online(!isAway);
    },
  };
};
export type World = ReturnType<typeof createWorld>;
export type Page = Awaited<ReturnType<World["openPage"]>>;
