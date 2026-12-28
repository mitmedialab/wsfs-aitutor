/**
 * Hocuspocus for the tests, as `hocuspocus/` does it, with nothing sent anywhere:
 * it has the document of every file somebody has open, merges what they type,
 * and hands each to the server a second after the last word. It can be away, and
 * it can be killed, and then has only what it handed over.
 */
import * as Y from "yjs";
import { documentFrom, say, type Host, type judgingServer } from "../wsfs/judging-server.harness";
import { CONTENT } from "./room-text";
import type { Enter } from "./room.svelte";

/** How long anything is on its way, in ms. */
const LATENCY_MS = 50;
const QUIET_MS = 1_000;
const LONGEST_MS = 5_000;
const AGAIN_MS = 2_000;
/** How long a page takes a connection that says nothing for one that is up (`SILENCE_MS` in `collaboration/hocuspocus.ts`). */
const SILENCE_MS = 30_000;

/** `isStored`: the server took it as all there is, and it is nothing else since. `dueSince`: since when it is to be stored. */
type Live = {
  entry: string;
  document: string;
  doc: Y.Doc;
  revision: number;
  absorbed: number;
  isStored: boolean;
  typedAt: number;
  dueSince?: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Connection = { room: string; doc: Y.Doc; readonly: boolean; by: string; isIn: boolean; onItsWay: number; visit: number; isSilent: boolean; isOver: () => void };

const encodedStateOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
/** Which file and document a room is of. An entry's id has one hyphen here (`E-f`), or is a UUID. */
const split = (room: string) => {
  const at = room.startsWith("E-") ? room.indexOf("-", 2) : 36;
  return { entry: room.slice(0, at), document: room.slice(at + 1) };
};
/** Whether `one` has everything that `other` has. */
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

  const take = (live: Live, updates: { id: number; update: Uint8Array }[]) => {
    for (const { id, update } of updates) {
      if (id <= live.absorbed) continue;
      Y.applyUpdate(live.doc, update);
      live.absorbed = id;
    }
  };

  const describe = ({ doc, revision, absorbed }: Live) => ({ state: encodedStateOf(doc), text: doc.getText(CONTENT).toString(), revision, absorbed });

  /** As quiet, once whoever has it open has typed nothing for a while. Then it is put down, if nobody has. */
  const store = (room: string): void => {
    const live = open.get(room);
    if (live === undefined) return;
    clearTimeout(live.timer);
    live.timer = undefined;
    const isUsed = membersOf(room).some(({ isIn }) => isIn);
    if (!live.isStored) {
      if (isServerAway()) return void (live.timer = setTimeout(() => store(room), AGAIN_MS));
      live.dueSince = undefined;
      live.revision = nextRevision(live.revision);
      const quiet = !isUsed || Date.now() - live.typedAt >= QUIET_MS * 0.9;
      const left = documents.put(live.entry, live.document, { ...describe(live), quiet });
      if (left === "over") return end(room);
      const isAll = left.length === 0;
      live.isStored = quiet && isAll;
      take(live, left);
      if (!quiet || !isAll) return storeSoon(room, live, quiet);
    }
    if (!isUsed) open.delete(room);
  };

  const storeSoon = (room: string, live: Live, now = false) => {
    clearTimeout(live.timer);
    live.dueSince ??= Date.now();
    const left = live.dueSince + LONGEST_MS - Date.now();
    live.timer = setTimeout(() => store(room), now ? 0 : Math.max(0, Math.min(QUIET_MS, left)));
  };

  const load = (entry: string, document: string): Live | "over" | undefined => {
    const room = `${entry}-${document}`;
    const known = open.get(room);
    if (known !== undefined) return known;
    if (isServerAway()) return undefined;
    const loaded = documents.load(entry, document);
    if (loaded === "over") return "over";
    const live: Live = { entry, document, doc: documentFrom({ ...loaded, updates: [] }), revision: loaded.revision, absorbed: 0, isStored: loaded.isUntouched, typedAt: 0 };
    open.set(room, live);
    live.doc.on("update", (update: Uint8Array, origin: unknown) => {
      live.isStored = false;
      if (connections.has(origin as Connection)) live.typedAt = Date.now();
      for (const one of membersOf(room))
        if (one !== origin && one.isIn) later(one, () => Y.applyUpdate(one.doc, update, one));
      storeSoon(room, live);
    });
    // Whoever stored it may have ended before it was a version of the file.
    if (!live.isStored) storeSoon(room, live);
    take(live, loaded.updates);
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
        if (membersOf(room).length === 0) store(room);
      },
    };
  };

  const host: Host = {
    edit: (entry, document, loaded, change) => {
      if (service.isAway) return undefined;
      const live = open.get(`${entry}-${document}`) ?? { doc: documentFrom({ ...loaded, updates: [] }), revision: loaded.revision, absorbed: 0 } as Live;
      take(live, loaded.updates);
      say(live.doc, change(live.doc.getText(CONTENT).toString()));
      live.revision = nextRevision(live.revision);
      return describe(live);
    },
    pull: (entry, document) => {
      if (service.isAway || isServerAway()) return;
      const room = `${entry}-${document}`;
      const isOpen = open.has(room);
      const live = load(entry, document);
      if (live === "over") return end(room);
      const loaded = documents.load(entry, document);
      if (live === undefined || loaded === "over") return;
      // Stored whether or not anything waits: a save may have made the file say less than the document does.
      live.isStored = false;
      take(live, loaded.updates);
      if (isOpen) storeSoon(room, live);
      else store(room);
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
