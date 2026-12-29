/**
 * What the tests of rooms live in: pages of the app's own client and rooms, on
 * one machine or several; a backend that judges as the real one does
 * (`../wsfs/judging-server.harness.ts`) and keeps each file's document; and
 * Hocuspocus between them (`hocuspocus-service.harness.ts`). Either can be away,
 * and Hocuspocus and any page can be killed. Nothing is sent anywhere, and time
 * is the test's own (`pass`).
 *
 * A step at a time and by hand in `room.harness.ts`; at random in
 * `bad-afternoons.harness.ts`.
 */
import { onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { inMemory } from "../wsfs/bytes";
import { judgingServer } from "../wsfs/judging-server.harness";
import { collectDigests, createInMemoryStorage } from "../wsfs/kept";
import { putBackAhead, type Entry } from "../wsfs/outbox";
import { connect } from "../wsfs/workspace";
import { createHocuspocus } from "./hocuspocus-service.harness";
import type { Room, Persist } from "./room.svelte";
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

const copyInto = (to: Y.Doc, from: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from));

/** What one computer keeps: the outbox, the bytes, a copy of each document, and whether what that has is known to be elsewhere. */
export const createMachine = () => {
  const disk = createInMemoryStorage();
  return { disk, bytes: disk.bytes, copies: new Map<string, { entry: string; doc: Y.Doc; isHandedOver: boolean }>() };
};

export const createWorld = (starters: Record<string, string>) => {
  takeTheClock();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  localStorage.clear();
  onTestFinished(() => (vi.restoreAllMocks(), localStorage.clear()));

  const server = judgingServer(starters);
  const backend = { isAway: false };
  const service = createHocuspocus(server.documents, () => backend.isAway);
  server.useHost(service.host);
  onTestFinished(service.stop);
  /** Every save any page made: what it said, and what was on that page's screen as it did. */
  const saves = new Map<string, { said: string; screen: string; at: number; page: { killedAt?: number } }>();

  /** A page of the app, with the workspace open on `machine`. */
  const openPage = async (machine = createMachine(), { by = "me", readonly = false } = {}) => {
    const me = server.client(by);
    const page: { isAlive: boolean; killedAt?: number } = { isAlive: true };
    const { transport } = me;
    if (backend.isAway) me.online(false);
    const { outboxStore } = machine.disk;
    /** As `indexed.ts` does: a page has in memory what it put, and the disk has it for the next page. */
    const held = inMemory();
    const restoredOutbox = machine.disk.restoreOutbox();
    const rows = new Map(restoredOutbox.entries.map((one) => [one.request.transaction, one]));
    for (const digest of collectDigests(rows.values())) {
      const content = await machine.bytes.read(digest);
      if (content !== undefined) await held.put(content, digest);
    }
    /** What it writes behind a row that another tab took out: that goes back, with its bytes. */
    const putBack = (written: Entry[]): Entry[] => {
      const isWritten = new Set([...machine.disk.restoreOutbox().entries, ...written].map(({ request }) => request.transaction));
      const back = putBackAhead(written, (one) => rows.get(one), (one) => isWritten.has(one));
      for (const digest of collectDigests(back)) void held.read(digest).then((content) => (content !== undefined && page.isAlive ? machine.bytes.put(content, digest) : undefined));
      return back;
    };
    const workspace = connect({
      workspace: "WS-1",
      user: by,
      transport,
      timing: TIMING,
      bytes: {
        put: async (content, digest) => (await held.put(content, digest), machine.bytes.put(content, digest)),
        read: async (digest) => (await held.read(digest)) ?? machine.bytes.read(digest),
        text: async (digest) => (await held.text(digest)) ?? machine.bytes.text(digest),
        // The disk keeps what another tab's rows name.
        forget: async (digests) => (await held.forget(digests), page.isAlive ? machine.bytes.forget(digests) : undefined),
      },
      outboxStore: {
        recordChange: (change) => {
          if (!page.isAlive) return;
          const { entries = [], removals = [] } = change;
          for (const one of entries) rows.set(one.request.transaction, one);
          for (const one of removals) rows.delete(one);
          outboxStore.recordChange({ ...change, entries: [...putBack(entries), ...entries] });
        },
        recordAnswers: (answers) => void (page.isAlive && outboxStore.recordAnswers(answers)),
      },
      restoredOutbox,
    });
    const persist: Persist = {
      documentsOf: (entry) => [...machine.copies].filter(([, one]) => one.entry === entry && !one.isHandedOver).map(([document]) => document),
      keep: (entry, document, doc) => {
        const copy = machine.copies.get(document) ?? { entry, doc: new Y.Doc(), isHandedOver: false };
        machine.copies.set(document, copy);
        copy.isHandedOver = false;
        copyInto(copy.doc, doc);
        copyInto(doc, copy.doc);
        let changes = 0;
        copy.doc.on("update", () => (changes += 1));
        const keep = (update: Uint8Array) => {
          if (!page.isAlive) return;
          Y.applyUpdate(copy.doc, update);
          copy.isHandedOver = false;
        };
        doc.on("update", keep);
        return {
          whenLoaded: Promise.resolve(),
          stop: async () => doc.off("update", keep),
          handOver: () => {
            const had = changes;
            return () => void (page.isAlive && changes === had && (copy.isHandedOver = true));
          },
        };
      },
    };
    const inHistory: string[] = [];
    const rooms = new Rooms(workspace, service.enterAs({ by, readonly }), persist, readonly, (entry) => inHistory.push(entry));

    const kill = () => {
      page.isAlive = false;
      page.killedAt ??= Date.now();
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

    const opened = Object.assign(page, {
      client: me,
      by,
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
    const { save } = workspace;
    workspace.save = (entry, typed) => {
      const submission = save(entry, typed);
      saves.set(submission.transaction, { said: typed.text, screen: rooms.get(entry)!.text.toString(), at: Date.now(), page });
      return submission;
    };
    return opened;
  };

  return {
    server,
    service,
    saves,
    openPage,
    /** What a file's document says, wherever it is. */
    shared: (name = "f") => service.says(`E-${name}`, server.documentName(name)),
    /** Hocuspocus has the file open: its document there. */
    room: (name = "f") => service.room(`E-${name}`, server.documentName(name)),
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
