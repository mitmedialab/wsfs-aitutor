/**
 * Hocuspocus for the tests, as `hocuspocus/` does it, with nothing sent anywhere:
 * it has the document of every file somebody has open, merges what they type,
 * and hands each to the server a second after the last word. What was written whole
 * over a file it makes in a copy, which it hands over before anybody sees it. It can
 * be away, and it can be killed, and then has only what it handed over.
 *
 * What it asks the server takes as long to get there as anything else, and so does
 * the answer: people type meanwhile, and either of the two can go away or die.
 */
import * as Y from "yjs";
import { documentFrom, makeEdits, type Host, type judgingServer, type Waiting } from "../wsfs/judging-server.harness";
import { CONTENT } from "./room-text";
import type { Enter } from "./room.svelte";

/** How long anything is on its way, in ms. */
const LATENCY_MS = 50;
const QUIET_MS = 1_000;
const LONGEST_MS = 5_000;
const AGAIN_MS = 2_000;
/** How long a page takes a connection that says nothing for one that is up (`SILENCE_MS` in `collaboration/hocuspocus.ts`). */
const SILENCE_MS = 30_000;

/**
 * `settled`: what it was when the server took it as all there is; it is unstored
 * whenever it is anything else. `dueSince`: since when it is to be stored.
 * `writes`: those that wait to be made in it. `making`: the oldest of them, made in
 * a copy that the server has yet to say it stored. `storing`: one store at a time.
 */
type Live = {
  entry: string;
  document: string;
  doc: Y.Doc;
  revision: number;
  changes: number;
  absorbed: number;
  settled?: { changes: number; absorbed: number };
  typedAt: number;
  dueSince?: number;
  timer?: ReturnType<typeof setTimeout>;
  isTryingAgain: boolean;
  writes: Map<number, { base: string; after: string }>;
  written: number;
  making?: { id: number; copy: Y.Doc };
  isMerging: boolean;
  storing: Promise<void>;
};
type Connection = { room: string; doc: Y.Doc; readonly: boolean; by: string; isIn: boolean; onItsWay: number; visit: number; isSilent: boolean; isOver: () => void };

const encodedStateOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
/** Which file and document a room is of. An entry's id has one hyphen here (`E-f`), or is a UUID. */
const split = (room: string) => {
  const at = room.startsWith("E-") ? room.indexOf("-", 2) : 36;
  return { entry: room.slice(0, at), document: room.slice(at + 1) };
};
/** Whether `one` has everything that `other` has. */
const textOf = (doc: Y.Doc) => doc.getText(CONTENT).toString();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const hasAllOf = (one: Y.Doc, other: Y.Doc) => Y.snapshotContainsUpdate(Y.snapshot(one), encodedStateOf(other));

export const createHocuspocus = (documents: ReturnType<typeof judgingServer>["documents"], isServerAway: () => boolean) => {
  const open = new Map<string, Live>();
  const connections = new Set<Connection>();
  const service = { isAway: false, joins: 0 };
  let revision = 0;
  const nextRevision = (last: number) => (revision = Math.max(revision, last, Date.now() * 1_000) + 1);
  const membersOf = (room: string) => [...connections].filter((one) => one.room === room);
  const leaveAll = (members: Iterable<Connection>) => {
    for (const one of members) Object.assign(one, { isIn: false, onItsWay: 0, visit: one.visit + 1, isSilent: false });
  };

  /** The file has another document, or none. */
  const end = (room: string) => {
    clearTimeout(open.get(room)?.timer);
    open.delete(room);
    const members = membersOf(room);
    leaveAll(members);
    for (const one of members) one.isOver();
  };

  const roomOf = ({ entry, document }: Live) => `${entry}-${document}`;
  /** Neither killed nor over since. */
  const isHere = (live: Live) => open.get(roomOf(live)) === live;
  const isUsed = (live: Live) => membersOf(roomOf(live)).some(({ isIn }) => isIn);
  const isUnstored = ({ changes, absorbed, settled }: Live) => settled?.changes !== changes || settled.absorbed !== absorbed;

  /** The server is asked, and answers, unless it is away at either moment. Nothing, if this was killed meanwhile: what was asked is done all the same. */
  const ask = async <T>(live: Live, question: () => T): Promise<T | undefined> => {
    await wait(LATENCY_MS);
    if (isServerAway()) throw new Error("away");
    const answer = question();
    await wait(LATENCY_MS);
    if (!isHere(live)) return undefined;
    if (isServerAway()) throw new Error("away");
    return answer;
  };

  /** Take in the updates that wait, and note the writes, each once. Answers how many updates were new. */
  const takeIn = (live: Live, waiting: Waiting[]): number => {
    let taken = 0;
    for (const one of waiting) {
      if (one.kind === "write") {
        if (one.id > live.written && !live.writes.has(one.id)) live.writes.set(one.id, one);
        continue;
      }
      if (one.id <= live.absorbed) continue;
      Y.applyUpdate(live.doc, one.update);
      live.absorbed = one.id;
      taken += 1;
    }
    return taken;
  };

  /** Make the writes that wait in it, if that isn't going on already. One that fails waits for the next pull, sweep or store. */
  const merge = async (live: Live): Promise<void> => {
    if (live.writes.size === 0 || live.isMerging) return;
    live.isMerging = true;
    await mergeAll(live).catch(() => undefined);
    live.isMerging = false;
    storeSoon(live, !isUsed(live));
  };

  /** The oldest first. See `#mergeAll` in `hocuspocus/src/documents.ts`. */
  const mergeAll = async (live: Live): Promise<void> => {
    while (live.writes.size > 0 && isHere(live)) {
      if (live.making === undefined) {
        const id = Math.min(...live.writes.keys());
        const text = textOf(live.doc);
        const copy = new Y.Doc();
        Y.applyUpdate(copy, encodedStateOf(live.doc));
        const edits = await ask(live, () => documents.merge(live.entry, { ...live.writes.get(id)!, text }));
        if (edits === undefined) return;
        if (edits === "over") throw new Error("no such versions");
        makeEdits(copy, edits);
        live.making = { id, copy };
      }
      await store(live);
      if (live.making !== undefined) return;
    }
  };

  /** One at a time. It fails if the server can't be reached, and is tried again by itself then. */
  const store = (live: Live): Promise<void> => {
    const storing = live.storing.then(() => storeNow(live));
    live.storing = storing.catch(() => undefined);
    return storing;
  };

  /** As quiet, once whoever has it open has typed nothing for a while; and with the write that is being made, if one is. */
  const storeNow = async (live: Live): Promise<void> => {
    const { making } = live;
    if (!isHere(live) || (!isUnstored(live) && making === undefined)) return;
    clearTimeout(live.timer);
    Object.assign(live, { timer: undefined, dueSince: undefined, isTryingAgain: false });
    const isQuiet = !isUsed(live) || Date.now() - live.typedAt >= QUIET_MS * 0.9;
    if (making !== undefined) Y.applyUpdate(making.copy, encodedStateOf(live.doc));
    const doc = making?.copy ?? live.doc;
    live.revision = nextRevision(live.revision);
    const { changes, absorbed, revision } = live;
    const said = { state: encodedStateOf(doc), text: textOf(doc), revision, absorbed, quiet: isQuiet && live.writes.size === 0, wrote: making?.id ?? null };
    let left: Waiting[] | "over" | undefined;
    try {
      left = await ask(live, () => documents.put(live.entry, live.document, said));
    } catch (reason) {
      if (isHere(live)) {
        clearTimeout(live.timer);
        live.isTryingAgain = true;
        live.timer = setTimeout(() => storeAndPutDown(live), AGAIN_MS);
      }
      throw reason;
    }
    if (left === undefined) return;
    if (left === "over") return end(roomOf(live));
    const isWritten = making !== undefined && !left.some(({ id }) => id === making.id);
    if (making !== undefined && isWritten) {
      live.making = undefined;
      live.writes.delete(making.id);
      live.written = making.id;
      // What it says now is owed a version, whether or not this changes it.
      live.changes += 1;
      Y.applyUpdate(live.doc, encodedStateOf(making.copy));
    }
    const isAll = takeIn(live, left) === 0;
    live.settled = isQuiet && isAll ? { changes, absorbed } : undefined;
    if (!isQuiet || !isAll || isWritten) storeSoon(live, isQuiet);
    void merge(live);
  };

  /** Then it is put down, if nobody has it open and there is no more to be done with it. */
  const storeAndPutDown = (live: Live): void =>
    void store(live).then(
      () => {
        if (!isHere(live) || isUsed(live) || live.isMerging) return;
        if (isUnstored(live) || live.making !== undefined) return live.isTryingAgain ? undefined : storeSoon(live, true);
        clearTimeout(live.timer);
        open.delete(roomOf(live));
      },
      () => undefined,
    );

  const storeSoon = (live: Live, now = false) => {
    if (!isHere(live)) return;
    clearTimeout(live.timer);
    live.dueSince ??= Date.now();
    const left = live.dueSince + LONGEST_MS - Date.now();
    live.timer = setTimeout(() => storeAndPutDown(live), now ? 0 : Math.max(0, Math.min(QUIET_MS, left)));
  };

  const load = (entry: string, document: string): Live | "over" | undefined => {
    const room = `${entry}-${document}`;
    const known = open.get(room);
    if (known !== undefined) return known;
    if (isServerAway()) return undefined;
    const loaded = documents.load(entry, document);
    if (loaded === "over") return "over";
    const live: Live = {
      entry, document, doc: documentFrom({ ...loaded, updates: [] }), revision: loaded.revision, changes: 0, absorbed: 0, typedAt: 0, isTryingAgain: false,
      // Whoever stored it may have ended before it was a version of the file.
      settled: loaded.isUntouched ? { changes: 0, absorbed: 0 } : undefined,
      writes: new Map(), written: 0, isMerging: false, storing: Promise.resolve(),
    };
    open.set(room, live);
    live.doc.on("update", (update: Uint8Array, origin: unknown) => {
      live.changes += 1;
      if (connections.has(origin as Connection)) live.typedAt = Date.now();
      for (const one of membersOf(room))
        if (one !== origin && one.isIn) later(one, () => Y.applyUpdate(one.doc, update, one));
      storeSoon(live);
    });
    takeIn(live, loaded.updates);
    if (isUnstored(live)) storeSoon(live);
    void merge(live);
    return live;
  };

  /** Unless the connection has gone by then, or brings nothing. */
  const later = (one: Connection, then: () => void) => {
    const { visit } = one;
    setTimeout(() => {
      if (one.visit === visit && connections.has(one) && !one.isSilent) then();
    }, LATENCY_MS);
  };

  /** Let in once both can be reached: a token is the server's to give. */
  const join = (one: Connection): void => {
    if (!connections.has(one) || one.isIn) return;
    const again = () => void setTimeout(() => join(one), AGAIN_MS);
    if (service.isAway || isServerAway()) return again();
    const { entry, document } = split(one.room);
    const live = load(entry, document);
    if (live === undefined) return again();
    if (live === "over") return one.isOver();
    one.visit += 1;
    later(one, () => {
      if (open.get(one.room) !== live || service.isAway) return again();
      Y.applyUpdate(one.doc, encodedStateOf(live.doc), one);
      if (!one.readonly) Y.applyUpdate(live.doc, encodedStateOf(one.doc), one);
      one.isIn = true;
    });
  };

  const enterAs = ({ by, readonly }: { by: string; readonly: boolean }): Enter => (room, doc, isOver) => {
    service.joins += 1;
    const one: Connection = { room, doc, readonly, by, isIn: false, onItsWay: 0, visit: 0, isSilent: false, isOver };
    const send = (update: Uint8Array, origin: unknown) => {
      if (!one.isIn || origin === one || readonly) return;
      one.onItsWay += 1;
      later(one, () => {
        one.onItsWay -= 1;
        const live = open.get(room);
        if (live) Y.applyUpdate(live.doc, update, one);
      });
    };
    doc.on("update", send);
    connections.add(one);
    join(one);
    return {
      get synced() {
        return one.isIn;
      },
      get hasAll() {
        const live = open.get(room);
        return one.isIn && one.onItsWay === 0 && live !== undefined && (!readonly || hasAllOf(live.doc, doc));
      },
      destroy: () => {
        doc.off("update", send);
        connections.delete(one);
        const live = open.get(room);
        if (live !== undefined && membersOf(room).length === 0) storeSoon(live, true);
      },
    };
  };

  const host: Host = {
    pull: (entry, document) => {
      if (service.isAway || isServerAway()) return;
      const room = `${entry}-${document}`;
      const isOpen = open.has(room);
      const live = load(entry, document);
      if (live === "over") return end(room);
      const loaded = documents.load(entry, document);
      if (live === undefined || loaded === "over") return;
      // Stored whether or not anything waits: a save may have made the file say less than the document does.
      live.changes += 1;
      takeIn(live, loaded.updates);
      storeSoon(live, !isOpen);
      void merge(live);
    },
  };
  const sweeping = setInterval(() => {
    if (!service.isAway && !isServerAway()) for (const { entry, document } of documents.waiting()) host.pull(entry, document);
  }, 30_000);

  /** All it has not handed over is gone. */
  const kill = () => {
    for (const { timer } of open.values()) clearTimeout(timer);
    open.clear();
    const members = [...connections];
    leaveAll(members);
    for (const one of members) join(one);
  };

  return Object.assign(service, {
    enterAs,
    host,
    /** What it has open of a file, as somebody who has their own way in would. */
    room: (entry: string, document: string): Y.Doc => {
      const live = load(entry, document);
      if (live === undefined || live === "over") throw new Error("no such room");
      return live.doc;
    },
    /** What the file's document says: here, or as the server has it. */
    says: (entry: string, document: string): string | undefined => {
      const live = open.get(`${entry}-${document}`)?.doc;
      const loaded = live === undefined ? documents.load(entry, document) : undefined;
      if (loaded === "over") return undefined;
      return (live ?? documentFrom(loaded!)).getText(CONTENT).toString();
    },
    /** How many are in a room, or trying to be. */
    members: () => connections.size,
    /** It can't be reached. What it has open it still has, and hands over. */
    away: (isAway: boolean) => {
      service.isAway = isAway;
      const members = [...connections];
      if (isAway) leaveAll(members);
      for (const one of members) join(one);
    },
    kill,
    /** A page's connection brings nothing more, either way, and the page doesn't notice until it has been silent for long. */
    silence: (doc: Y.Doc) => {
      for (const one of connections) {
        if (one.doc !== doc || !one.isIn) continue;
        const { visit } = one;
        one.isSilent = true;
        setTimeout(() => {
          if (one.visit !== visit) return;
          leaveAll([one]);
          join(one);
        }, SILENCE_MS);
      }
    },
    /** A page that is killed says no goodbye. */
    drop: (doc: Y.Doc) => {
      for (const one of connections) if (one.doc === doc) connections.delete(one);
    },
    stop: () => clearInterval(sweeping),
  });
};
