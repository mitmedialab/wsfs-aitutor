/**
 * Hocuspocus for the tests, as `hocuspocus/` does it, with nothing sent anywhere:
 * it has the document of every file somebody has open, merges what they type,
 * and hands each to the server a second after the last word. What was written whole
 * over a file it makes in a copy, which it hands over before anybody sees it. It can
 * be away, and it can be killed, and then has only what it handed over.
 *
 * What it asks the server takes as long to get there as anything else, and so does
 * the answer: people type meanwhile, and either of the two can go away or die.
 *
 * Not here: how it says it is doing (`say`), what it takes out of a document that no
 * file's text has (`#tidy`), and that it remembers only the newest writes it made.
 */
import * as Y from "yjs";
import { applyIfReadable, documentFrom, makeEdits, type Host, type judgingServer, type Listed } from "../wsfs/judging-server.harness";
import { CONTENT } from "./room-text";
import type { Enter, Told } from "./room.svelte";

/** How long anything is on its way, in ms. */
const LATENCY_MS = 50;
const QUIET_MS = 1_000;
const LONGEST_MS = 5_000;
const AGAIN_MS = 2_000;
/** How long a page takes a connection that says nothing for one that is up (`SILENCE_MS` in `collaboration/hocuspocus.ts`). */
const SILENCE_MS = 30_000;
/** The most it leaves between two tries (`LONGEST_WAIT_MS` there), and how long it is let in for at a time (`TOKEN_SECONDS` in the backend). */
const LONGEST_WAIT_MS = 15_000;
const TOKEN_MS = 600_000;

/**
 * As `Kept` in `hocuspocus/src/documents.ts`. `settled`: what it was when the server
 * took it as all there is; it is unstored whenever it is anything else. `applied`: the
 * updates in it that the server was not heard to have let go, by their keys.
 * `dueSince`: since when it is to be stored. `writes`: those that wait to be made in
 * it. `making`: the oldest of them, made in a copy that the server has yet to say it
 * stored. `made`: those that were. `relisted`: those of them that a list has again.
 * `owes`: one was forgotten since the last store began. `storing`: one store at a
 * time. `includes`: the version that it is known to have all of. `loader`: the name it
 * was loaded under. `isSuperseded`: the server refused a store under it.
 */
type Live = {
  entry: string;
  document: string;
  doc: Y.Doc;
  revision: number;
  changes: number;
  applied: Set<string>;
  settled?: { changes: number };
  typedAt: number;
  dueSince?: number;
  timer?: ReturnType<typeof setTimeout>;
  isTryingAgain: boolean;
  lists: number;
  writes: Map<string, Noted>;
  made: Set<string>;
  relisted: Set<string>;
  making?: { key: string; copy: Y.Doc };
  includes?: string;
  toldOf: number;
  lacks: boolean;
  owes: boolean;
  isMerging: boolean;
  storing: Promise<void>;
  loader: string;
  isSuperseded: boolean;
};
/** As `Noted` there: the newest list that had the write and the newest that didn't, and whether the server has no such versions. */
type Noted = { base: string; after: string; seenAt: number; missedAt: number; isUnknown: boolean };
type Connection = {
  room: string; doc: Y.Doc; readonly: boolean; by: string; isIn: boolean; onItsWay: number; visit: number; isSilent: boolean; told: Told;
  /** When it is told next which version it has all of: never before what it was told of last. */
  toldAt: number;
  /** How long until the next try, and that try. */
  wait: number; again?: ReturnType<typeof setTimeout>;
};

/** As `isWhole` there: nothing in it rests on characters that are missing. */
const isWhole = ({ store }: Y.Doc) => store.pendingStructs === null && store.pendingDs === null;
const encodedStateOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
/** Which file and document a room is of. An entry's id has one hyphen here (`E-f`), or is a UUID. */
const split = (room: string) => {
  const at = room.startsWith("E-") ? room.indexOf("-", 2) : 36;
  return { entry: room.slice(0, at), document: room.slice(at + 1) };
};
const textOf = (doc: Y.Doc) => doc.getText(CONTENT).toString();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Whether `one` has everything that `other` has. */
const hasAllOf = (one: Y.Doc, other: Y.Doc) => Y.snapshotContainsUpdate(Y.snapshot(one), encodedStateOf(other));

export const createHocuspocus = (documents: ReturnType<typeof judgingServer>["documents"], isServerAway: () => boolean) => {
  const open = new Map<string, Live>();
  const connections = new Set<Connection>();
  /** `slowness`: how much longer than an update the word takes that goes out after it, in ms. It says so twice when that is more than none. */
  const service = { isAway: false, joins: 0, slowness: () => 0 };
  let revision = 0;
  let loads = 0;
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
    for (const one of members) one.told.over();
  };

  const roomOf = ({ entry, document }: Live) => `${entry}-${document}`;
  /** Neither killed nor over since. */
  const isHere = (live: Live) => open.get(roomOf(live)) === live;
  const isUsed = (live: Live) => membersOf(roomOf(live)).some(({ isIn }) => isIn);
  const isUnstored = ({ changes, applied, relisted, settled }: Live) => settled?.changes !== changes || applied.size > 0 || relisted.size > 0;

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

  /**
   * Which version a page has all of by now: on its connection, after the updates that
   * bring that, which take as long. Everybody who is in, or one who has just come.
   */
  const tell = (live: Live, to = membersOf(roomOf(live)).filter(({ isIn }) => isIn)) => {
    const { includes } = live;
    if (includes === undefined) return;
    for (const one of to) {
      const slowness = service.slowness();
      one.toldAt = Math.max(one.toldAt, Date.now() + LATENCY_MS + slowness);
      for (const _ of slowness > 0 ? "12" : "1") later(one, () => one.told.includes(includes), one.toldAt - Date.now());
    }
  };

  /** Take in the updates that wait, and note the writes, each once. Answers how many updates there were. See `#takeIn` in `hocuspocus/src/documents.ts`. */
  const takeIn = (live: Live, { updates, includes }: Listed, asked: number): number => {
    let taken = 0;
    for (const one of updates) {
      if (one.kind === "write") {
        const noted = live.writes.get(one.key);
        if (live.made.has(one.key)) live.relisted.add(one.key);
        else if (noted !== undefined) noted.seenAt = Math.max(noted.seenAt, asked);
        else live.writes.set(one.key, { base: one.base, after: one.after, seenAt: asked, missedAt: -1, isUnknown: false });
        continue;
      }
      if (!applyIfReadable(live.doc, one.update)) live.lacks = true;
      live.applied.add(one.key);
      taken += 1;
    }
    for (const [key, noted] of live.writes) {
      if (key === live.making?.key || updates.some((one) => one.key === key)) continue;
      noted.missedAt = Math.max(noted.missedAt, asked);
      forget(live, key);
    }
    if (includes !== null && !live.lacks && isWhole(live.doc) && live.writes.size === 0 && asked >= live.toldOf) {
      const isNews = includes !== live.includes || asked === 0;
      Object.assign(live, { includes, toldOf: asked });
      if (isNews) tell(live);
    }
    return taken;
  };

  /** A write that the newest list lacks and whose versions the server doesn't have: a backup from before it was put back. See `#forget` there. */
  const forget = (live: Live, key: string): boolean => {
    const noted = live.writes.get(key);
    if (noted === undefined || !noted.isUnknown || noted.missedAt <= noted.seenAt) return false;
    live.writes.delete(key);
    live.owes = true;
    live.changes += 1;
    return true;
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
        const [key, write] = [...live.writes][0]!;
        const text = textOf(live.doc);
        const copy = new Y.Doc();
        Y.applyUpdate(copy, encodedStateOf(live.doc));
        const edits = await ask(live, () => documents.merge(live.entry, { base: write.base, after: write.after, text })).catch((reason) => {
          write.isUnknown = false;
          throw reason;
        });
        if (edits === undefined) return;
        write.isUnknown = edits === "over";
        if (edits === "over") {
          if (forget(live, key)) continue;
          throw new Error("no such versions");
        }
        // One that can't be read is let go of, with nothing made of it.
        if (edits !== "unreadable") makeEdits(copy, edits);
        live.making = { key, copy };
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

  /**
   * The server refused a store, since somebody else was the last to load the document: its
   * database was put back to a day before this was loaded. This one is alive, and says so.
   * One that was killed can't. What the other stored is taken in before anything is stored
   * over it. Whether this has the document now.
   */
  const claim = async (live: Live): Promise<boolean> => {
    if (!live.isSuperseded) return true;
    const claimed = (live.lists += 1);
    const loaded = await ask(live, () => documents.load(live.entry, live.document, live.loader));
    if (loaded === undefined) return false;
    if (loaded === "over") return end(roomOf(live)), false;
    live.isSuperseded = false;
    if (!loaded.isUntouched) Y.applyUpdate(live.doc, loaded.state);
    takeIn(live, loaded, claimed);
    return true;
  };

  /** Tried again by itself. */
  const storeAgain = (live: Live): void => {
    if (!isHere(live)) return;
    clearTimeout(live.timer);
    live.isTryingAgain = true;
    live.timer = setTimeout(() => storeAndPutDown(live), AGAIN_MS);
  };

  /** As quiet, once whoever has it open has typed nothing for a while; and with the write that is being made, if one is. */
  const storeNow = async (live: Live): Promise<void> => {
    const { making, loader } = live;
    if (!isHere(live) || (!isUnstored(live) && making === undefined)) return;
    clearTimeout(live.timer);
    Object.assign(live, { timer: undefined, dueSince: undefined, isTryingAgain: false });
    const hasIt = await claim(live).catch((reason) => (storeAgain(live), Promise.reject(reason)));
    if (!hasIt) return;
    const isQuiet = !isUsed(live) || Date.now() - live.typedAt >= QUIET_MS * 0.9;
    if (making !== undefined) Y.applyUpdate(making.copy, encodedStateOf(live.doc));
    const doc = making?.copy ?? live.doc;
    live.revision = nextRevision(live.revision);
    const { changes, revision } = live;
    const absorbed = [...live.applied];
    live.owes = false;
    const wrote = making?.key ?? [...live.relisted][0] ?? null;
    const said = { state: encodedStateOf(doc), text: textOf(doc), revision, absorbed, quiet: isQuiet && live.writes.size === 0 && isWhole(live.doc), wrote, loader };
    let left: Listed | "over" | undefined;
    const asked = (live.lists += 1);
    try {
      const answer = await ask(live, () => documents.put(live.entry, live.document, said));
      live.isSuperseded = answer === "superseded";
      if (answer === "superseded") throw new Error("another has loaded it since");
      left = answer;
    } catch (reason) {
      storeAgain(live);
      throw reason;
    }
    if (left === undefined) return;
    if (left === "over") return end(roomOf(live));
    for (const key of absorbed) live.applied.delete(key);
    const isLetGo = wrote !== null && !left.updates.some(({ key }) => key === wrote);
    if (isLetGo) live.relisted.delete(wrote);
    if (making !== undefined && isLetGo) {
      live.making = undefined;
      live.writes.delete(making.key);
      live.made.add(making.key);
      // What it says now is owed a version, whether or not this changes it.
      live.changes += 1;
      Y.applyUpdate(live.doc, encodedStateOf(making.copy));
    }
    const isAll = takeIn(live, left, asked) === 0;
    live.settled = isQuiet && isAll ? { changes } : undefined;
    if (!isQuiet || !isAll || isLetGo || live.relisted.size > 0 || live.owes) storeSoon(live, isQuiet);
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
    const loader = `L-${(loads += 1)}`;
    const loaded = documents.load(entry, document, loader);
    if (loaded === "over") return "over";
    const live: Live = {
      entry, document, doc: documentFrom({ ...loaded, updates: [] }), revision: loaded.revision, changes: 0, typedAt: 0, isTryingAgain: false,
      // Whoever stored it may have ended before it was a version of the file.
      settled: loaded.isUntouched ? { changes: 0 } : undefined,
      applied: new Set(), lists: 0, writes: new Map(), made: new Set(), relisted: new Set(), toldOf: 0, lacks: false, owes: false, isMerging: false, storing: Promise.resolve(), loader, isSuperseded: false,
    };
    open.set(room, live);
    live.doc.on("update", (update: Uint8Array, origin: unknown) => {
      live.changes += 1;
      if (connections.has(origin as Connection)) live.typedAt = Date.now();
      for (const one of membersOf(room))
        if (one !== origin && one.isIn) later(one, () => Y.applyUpdate(one.doc, update, one));
      storeSoon(live);
    });
    takeIn(live, loaded, 0);
    if (isUnstored(live)) storeSoon(live);
    void merge(live);
    return live;
  };

  /** Unless the connection has gone by then, or brings nothing. */
  const later = (one: Connection, then: () => void, ms = LATENCY_MS) => {
    const { visit } = one;
    setTimeout(() => {
      if (one.visit === visit && connections.has(one) && !one.isSilent) then();
    }, ms);
  };

  /** It tries by itself, later each time, whether or not it could be let in by now. */
  const joinLater = (one: Connection): void => {
    clearTimeout(one.again);
    one.again = setTimeout(() => join(one), one.wait * (0.5 + Math.random() / 2));
    one.wait = Math.min(one.wait * 2, LONGEST_WAIT_MS);
  };
  /** Let in once both can be reached: a token is the server's to give. */
  const join = (one: Connection): void => {
    if (!connections.has(one) || one.isIn) return;
    clearTimeout(one.again);
    const again = () => joinLater(one);
    if (service.isAway || isServerAway()) return again();
    const { entry, document } = split(one.room);
    const live = load(entry, document);
    if (live === undefined) return again();
    if (live === "over") return one.told.over();
    const visit = (one.visit += 1);
    later(one, () => {
      if (open.get(one.room) !== live || service.isAway) return again();
      Y.applyUpdate(one.doc, encodedStateOf(live.doc), one);
      if (!one.readonly) Y.applyUpdate(live.doc, encodedStateOf(one.doc), one);
      Object.assign(one, { isIn: true, wait: AGAIN_MS });
      tell(live, [one]);
      // Its token runs out, and it asks for the next at once.
      setTimeout(() => {
        if (one.visit !== visit || !connections.has(one)) return;
        leaveAll([one]);
        join(one);
      }, TOKEN_MS);
    });
  };

  const enterAs = ({ by, readonly }: { by: string; readonly: boolean }): Enter => (room, doc, told) => {
    service.joins += 1;
    const one: Connection = { room, doc, readonly, by, isIn: false, onItsWay: 0, visit: 0, isSilent: false, toldAt: 0, told, wait: AGAIN_MS };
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
        clearTimeout(one.again);
        connections.delete(one);
        const live = open.get(room);
        if (live !== undefined && membersOf(room).length === 0) storeSoon(live, true);
      },
    };
  };

  const pullNow = async (entry: string, document: string): Promise<void> => {
    if (service.isAway || isServerAway()) return;
    const room = `${entry}-${document}`;
    const isOpen = open.has(room);
    const live = load(entry, document);
    if (live === "over") return end(room);
    if (live === undefined) return;
    // Stored whether or not anything waits: a save may have made the file say less than the document does.
    live.changes += 1;
    const asked = (live.lists += 1);
    // What waits came with it, if it was only opened for this.
    const loaded = isOpen ? await ask(live, () => documents.load(entry, document)).catch(() => undefined) : undefined;
    if (loaded === "over") return end(room);
    if (!isHere(live)) return;
    if (loaded !== undefined) takeIn(live, loaded, asked);
    storeSoon(live, !isOpen);
    void merge(live);
  };
  /** For each document that is pulled: that pull, and whether anybody asked for one meanwhile. One comes after it then, for all of them. */
  const pulling = new Map<string, { isAskedAgain: boolean }>();
  const host: Host = {
    pull: (entry, document) => {
      const room = `${entry}-${document}`;
      const under = pulling.get(room);
      if (under !== undefined) return void (under.isAskedAgain = true);
      const mine = { isAskedAgain: false };
      pulling.set(room, mine);
      void pullNow(entry, document).finally(() => {
        pulling.delete(room);
        if (mine.isAskedAgain) host.pull(entry, document);
      });
    },
  };
  const sweeping = setInterval(() => {
    if (!service.isAway && !isServerAway()) for (const { entry, name } of documents.waiting()) host.pull(entry, name);
  }, 30_000);

  /** All it has not handed over is gone. */
  const kill = () => {
    for (const { timer } of open.values()) clearTimeout(timer);
    open.clear();
    const members = [...connections];
    leaveAll(members);
    for (const one of members) joinLater(one);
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
      if (!isAway) return;
      leaveAll(members);
      for (const one of members) joinLater(one);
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
