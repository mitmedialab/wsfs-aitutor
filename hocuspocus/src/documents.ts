/**
 * The documents people have open, over Hocuspocus, which merges what they type
 * and sends it to each other. What is here is what the backend needs besides:
 *
 *   - A DOCUMENT IS NEVER PUT DOWN BEFORE THE BACKEND HAS IT. A store that failed
 *     is tried again for as long as it takes. Hocuspocus alone keeps such a
 *     document only until somebody else joins and leaves.
 *   - What a browser could give the backend but not this service (`Waiting`) is
 *     taken in, whether or not anybody has the file open.
 *   - What somebody wrote in a file without having it open (the tutor, a program)
 *     waits at the backend too, and is merged into the document here, once.
 *
 * All of it may be lost with this process: every browser brings back what it
 * has and this lacks, and nothing is there twice (`seed.ts`).
 *
 * NOTHING HERE COUNTS ON THE ORDER OF WHAT WAITS, nor on this process having
 * begun after the backend's database did. Each thing that waits has a key that
 * is never used twice, and is let go by that key alone. So a database that was
 * put back to an earlier day under a process that kept running loses nothing
 * that was typed: what it lists again is taken in or named again, and what is
 * new has a new key.
 *
 * WHAT IT CAN DO IS MAKE A WRITE TWICE. A write from outside that waits again
 * after the database was put back is made a second time, and the file then has
 * its words twice, when this process no longer knows that it made it: the
 * document was put down and loaded since, the process is another one, or it
 * was made more than a thousand writes of that document ago (`made`).
 */
import { randomUUID } from "node:crypto";

import { Hocuspocus, type Document } from "@hocuspocus/server";
import * as Y from "yjs";

import { Refusal, readRoom, type Backend, type Edit, type Listed, type Store, type Write } from "./backend.ts";
import { buildSeed, CONTENT } from "./seed.ts";
import { readToken } from "./token.ts";

export type Timing = {
  /** How long nobody types before it is stored, and how long they may go on before it is all the same. */
  quietMs: number;
  mostMs: number;
  /** After a store that failed, the next try: twice as long each time, up to the longest. */
  againMs: number;
  longestAgainMs: number;
  /** How long the backend may say nothing before this service says it is not well. */
  silentMs: number;
  /** How long a file may be owed something, here or at the backend, before this service says it is not well. */
  owedMs: number;
};
export const TIMING: Timing = { quietMs: 1_000, mostMs: 5_000, againMs: 1_000, longestAgainMs: 30_000, silentMs: 90_000, owedMs: 300_000 };

/** How many writes that were made in a document are remembered, the newest. */
const MADE_REMEMBERED = 1_000;
/** How many of the documents that wait are seen to at a time. */
const SWEPT_AT_ONCE = 8;

/** What is known of a document beside what is in it. */
type Kept = {
  /** How often it changed, or its file did (`pull`). */
  changes: number;
  /**
   * The updates of what waited that are in it and that the backend was not
   * heard to have let go, by their keys. Each store names them.
   */
  applied: Set<string>;
  /**
   * What it was when the backend last took it as all there is: stored when
   * nobody typed, with nothing more waiting. It is unstored whenever it is
   * anything else than that, or has something to name.
   */
  settled?: { changes: number };
  revision: number;
  /**
   * The name it was loaded under, which every question about it and every store
   * of it gives. `isSuperseded`: the backend refused a store under it, and is
   * told once more that this is who has the document before the next.
   */
  loader: string;
  isSuperseded: boolean;
  /** When somebody who has it open last typed. */
  typedAt: number;
  /** Since when it says something that the backend was not given, if it does. */
  behindSince?: number;
  /** After a store that failed: how many have in a row, and the next try. */
  failures: number;
  again?: NodeJS.Timeout;
  /** The backend has another document for the file, or none: nothing of this one is wanted. */
  isOver: boolean;
  /** How often the backend was asked for what waits. Each list is known by the number it was asked with. */
  lists: number;
  /** The writes from outside that wait to be merged into it, by their keys, the oldest first; and since when any has. */
  writes: Map<string, Noted>;
  writesSince?: number;
  /** One of them was forgotten since the last store began: what the document says is owed a version. */
  owes: boolean;
  /**
   * The oldest of `writes`, made in a copy of the document. It is in nobody's
   * document until the backend has answered that it stored that copy.
   */
  making?: { key: string; copy: Y.Doc };
  /**
   * The writes that were made in it here, the newest of them, by key. One of
   * these that the backend lists has to be let go (`relisted`), and is in the
   * document already: it is named again and never merged again. The list may
   * be an old one, asked for before the write was made, or the backend's
   * database was put back. Which of the two is not asked: to name a write that
   * waits no more costs a store and changes nothing.
   *
   * ONE THAT IS OLDER THAN THOSE REMEMBERED, and waits again after the database
   * was put back, is merged a second time, as is one made before the document
   * was last loaded: the file then has its words twice.
   */
  made: Set<string>;
  relisted: Set<string>;
  /** The merging of `writes`, while it goes on: one at a time. */
  merging?: Promise<void>;
  /**
   * The version of the file that it is known to have every character of, as
   * everybody who has it open was last told, and the number of the list that
   * said so. `lacks`: an update could not be read, so nothing is known any more.
   * (One that rests on characters that are missing is another matter: `isWhole`.)
   */
  includes?: string;
  toldOf: number;
  lacks: boolean;
};

/**
 * A write that is noted: the numbers of the newest list that had it and of the
 * newest that didn't, and whether the backend said it has no such versions.
 */
type Noted = Write & { seenAt: number; missedAt: number; isUnknown: boolean };

/**
 * Whether a document has all that its updates rest on. An update that came
 * without what it was typed after is held by Yjs until that comes, and shows
 * nowhere in the text: the document says less than whoever handed it in saw.
 */
const isWhole = ({ store }: Y.Doc) => store.pendingStructs === null && store.pendingDs === null;

/** The first message of y-protocols' sync: what somebody has, to be sent what they lack. */
const SYNC_STEP_1 = 0;

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
const first = <T>(of: Iterable<T>): T | undefined => of[Symbol.iterator]().next().value;

/** The origin of a change made here and not by a connection: Hocuspocus's own shape for it. */
const MADE_HERE = { source: "local" as const, context: { user: "" } };

/** What no file's text has: an editor ends lines with "\n" alone, and no Postgres column takes U+0000. */
const UNSTORABLE = /\r\n?|\0/g;

/** `edits`, in order and not over each other, each placed in the text as it is now. */
const makeEdits = (text: Y.Text, edits: Edit[]) => {
  for (const { at, remove, insert } of edits.toReversed()) {
    if (remove > 0) text.delete(at, remove);
    if (insert !== "") text.insert(at, insert);
  }
};

/**
 * What is in a document beside the characters of its text. Whoever may type can
 * put it there, though no editor of ours does: pictures and formats in the text,
 * and maps, lists and texts of other names. It would be in everybody's for good.
 */
const listOthers = (document: Y.Doc, text: Y.Text): Y.Item[] =>
  [...document.store.clients.values()].flat().filter(
    (item): item is Y.Item =>
      item instanceof Y.Item && !item.deleted && !(item.parent === text && item.parentSub === null && item.content instanceof Y.ContentString),
  );

/** Who somebody is and until when their token lasts. */
type Context = { user: string; until?: number };

/**
 * How this service is doing, for whoever looks after it. `why` is null when it
 * is well. The seconds are whole, and 0 where there is nothing to count.
 */
export type Health = {
  ok: boolean;
  /**
   * - `backend-silent`: the backend has not answered for `silentMs`, or never.
   * - `backend-refuses`: it doesn't take this service's secret.
   * - `owed`: a file has been owed something for `owedMs`: its document is
   *   unstored, a write is not merged into it, the backend lists it as waiting,
   *   or its document is incomplete.
   */
  why: "backend-silent" | "backend-refuses" | "owed" | null;
  documents: number;
  connections: number;
  /** Documents that say something the backend was not given, and for how long the oldest has. */
  unstored: number;
  oldestUnstoredSeconds: number;
  /** Documents with a write from outside that is not merged, and for how long the oldest has. */
  unmerged: number;
  oldestUnmergedSeconds: number;
  /** Documents the backend listed as waiting when last asked, and for how long the oldest has been listed. */
  waiting: number;
  oldestWaitingSeconds: number;
  /**
   * Documents that hold an update whose earlier characters are missing, open or
   * not, and for how long the oldest has. No version is made of one, and the
   * backend's own count of its waiting begins again with every store.
   */
  incomplete: number;
  oldestIncompleteSeconds: number;
  /** How long ago the backend last answered anything, or since this began if it never has. */
  backendSilentSeconds: number;
  backendRefuses: boolean;
};

export class LiveDocuments {
  readonly hocuspocus: Hocuspocus<Context>;
  readonly #backend: Backend;
  readonly #timing: Timing;
  readonly #remembered: number;
  readonly #kept = new WeakMap<Document, Kept>();
  /** For each document that is pulled: the pull under way, and the one that comes after it for whoever asked meanwhile. */
  readonly #pulling = new Map<string, { now: Promise<void>; next?: Promise<void> }>();
  /** The documents whose pull failed, which is tried again: how often it has, and the next try. */
  readonly #owed = new Map<string, { failures: number; again: NodeJS.Timeout }>();
  /** What the backend listed as waiting when last asked, and since when it says each has. */
  #listed = new Map<string, number>();
  /**
   * Since when each document has not been whole, by its room. Kept here and not
   * with the document, which is put down and loaded again at every sweep while
   * nobody has it open. `missed`: how many lists in a row lacked it while it was
   * not open.
   */
  #incomplete = new Map<string, { since: number; missed: number }>();
  /** What the backend last said as it would not hand a document over, by room, while it won't: said in the log once. */
  #refused = new Map<string, string>();
  #sweeping?: Promise<void>;
  readonly #startedAt = Date.now();
  /** "finishing": nobody types any more. "finished": nothing is stored any more, for the next process may have the documents. */
  #stage: "running" | "finishing" | "finished" = "running";

  constructor(backend: Backend, secret: string, timing = TIMING, remembered = MADE_REMEMBERED) {
    this.#remembered = remembered;
    this.#backend = backend;
    this.#timing = timing;
    this.hocuspocus = new Hocuspocus({
      quiet: true,
      debounce: timing.quietMs,
      maxDebounce: timing.mostMs,
      onAuthenticate: async ({ token, documentName, connectionConfig, instance }) => {
        const pass = readToken(secret, token, documentName);
        if (pass === undefined) throw new Refusal("not-allowed");
        // One that is over is still here for as long as it takes to put it down.
        const document = instance.documents.get(documentName);
        if (document !== undefined && this.#keptOf(document).isOver) throw new Refusal("other-document");
        connectionConfig.readOnly = !pass.write;
        return { user: pass.user, until: pass.exp * 1000 };
      },
      // Their right to be here is asked about again: their browser comes back with a new token, if it gets one.
      connected: async ({ connection, context }) => {
        const wait = Math.max(0, (context.until ?? 0) - Date.now());
        const expiry = setTimeout(() => connection.close({ code: 4401, reason: "token-expired" }), wait).unref();
        connection.onClose(() => clearTimeout(expiry));
      },
      onLoadDocument: ({ document }) => this.#load(document),
      // Somebody's document is brought up to this one: once that has been sent, they are told what they have.
      beforeSync: async ({ type, document, connection }) => {
        if (type === SYNC_STEP_1) setImmediate(() => this.#tell(document, connection));
      },
      afterLoadDocument: async ({ document }) => {
        if (this.#isUnstored(document)) this.#storeSoon(document);
        void this.#merge(document).catch(() => undefined);
      },
      onStoreDocument: ({ document }) => this.#store(document),
      beforeUnloadDocument: async ({ document }) => {
        const kept = this.#keptOf(document);
        if (this.#stage === "finished") return;
        // Not put down while a write is merged, which ends with a store, nor unstored.
        if (kept.merging !== undefined) throw undefined;
        if (!this.#isUnstored(document) && kept.making === undefined) return;
        // After a failure there is a next try already.
        if (kept.again === undefined) this.#storeSoon(document, true);
        throw undefined;
      },
    });
  }

  /**
   * The backend says the file changed without this service: take in what waits for
   * its document, merge what was written from outside, and store it, once.
   *
   * ONE AT A TIME FOR EACH, AND AT MOST ONE MORE AFTER IT, which is for everybody
   * who asked meanwhile: what they were told of came before it began. One that
   * the backend didn't answer is tried again, later each time.
   */
  pull(room: string): Promise<void> {
    const under = this.#pulling.get(room);
    if (under?.next !== undefined) return under.next;
    const begin = (): Promise<void> => {
      const now = this.#pullOrLater(room);
      const mine = { now };
      this.#pulling.set(room, mine);
      const forget = () => void (this.#pulling.get(room) === mine && this.#pulling.delete(room));
      now.then(forget, forget);
      return now;
    };
    if (under === undefined) return begin();
    under.next = under.now.catch(() => undefined).then(begin);
    return under.next;
  }

  async #pullOrLater(room: string): Promise<void> {
    const before = this.#owed.get(room);
    clearTimeout(before?.again);
    this.#owed.delete(room);
    try {
      await this.#pull(room);
      this.#refused.delete(room);
    } catch (problem) {
      // Another document's, or no text's: there is nothing to come back for.
      // SAID ONCE, WITH THE BACKEND'S REASON: a file it lists as waiting and won't hand over
      // (its starting text is damaged, say) waits for good, and only the backend's log says more.
      if (problem instanceof Refusal && problem.said !== undefined && this.#refused.get(room) !== problem.said) {
        this.#refused.set(room, problem.said);
        console.warn(`${room}: the backend won't hand over its document (${problem.said}). If it goes on waiting, the backend's log says why, under the file's id (the first 36 characters).`);
      }
      if (!(problem instanceof Refusal && problem.reason !== "away") && this.#stage === "running") {
        const failures = (before?.failures ?? 0) + 1;
        const wait = Math.min(this.#timing.longestAgainMs, this.#timing.againMs * 2 ** (failures - 1));
        const again = setTimeout(() => void this.pull(room).catch(() => undefined), wait).unref();
        this.#owed.set(room, { failures, again });
      }
      throw problem;
    }
  }

  /**
   * See to every document the backend lists as waiting: ones with something
   * handed in or written, and ones whose file says less than they do. Loaded or
   * not, each is stored once more, which is what makes the file say it.
   */
  sweep(): Promise<void> {
    const sweeping = (this.#sweeping ??= this.#sweep().finally(() => (this.#sweeping = undefined)));
    return sweeping;
  }

  async #sweep(): Promise<void> {
    const waiting = await this.#backend.waiting();
    this.#listed = new Map(waiting.map(({ entry, name, since }) => [`${entry}-${name}`, Date.parse(since) || Date.now()]));
    // Neither open nor waiting, twice: the file is gone. (Once is a list asked just after
    // a store, which the backend leaves out for a moment.)
    for (const [room, one] of this.#incomplete) {
      one.missed = this.#listed.has(room) || this.hocuspocus.documents.has(room) ? 0 : one.missed + 1;
      if (one.missed >= 2) this.#incomplete.delete(room);
    }
    for (const room of this.#refused.keys()) if (!this.#listed.has(room)) this.#refused.delete(room);
    const next = this.#listed.keys();
    const see = async () => {
      for (const room of next) await this.pull(room).catch(() => undefined);
    };
    await Promise.all(Array.from({ length: SWEPT_AT_ONCE }, see));
  }

  /** Whether the backend didn't answer when it was last asked: it is asked again soon. */
  get isBackendAway(): boolean {
    return this.#backend.isAway;
  }

  /** Disconnect one person, whose access changed, or everybody. They may ask to come back. */
  close(room: string, user: string | null): void {
    const document = this.hocuspocus.documents.get(room);
    for (const connection of document?.getConnections() ?? [])
      if (user === null || connection.context.user === user)
        connection.close({ code: 4403, reason: user === null ? "document-over" : "access-changed" });
  }

  say(): Health {
    const now = Date.now();
    const kept = [...this.hocuspocus.documents.values()].flatMap((document) => {
      const one = this.#kept.get(document);
      return one === undefined || one.isOver ? [] : [one];
    });
    const count = (since: (number | undefined)[]) => {
      const known = since.flatMap((one) => (one === undefined ? [] : [one]));
      return { many: known.length, seconds: Math.floor((now - Math.min(now, ...known)) / 1000) };
    };
    const unstored = count(kept.map(({ behindSince }) => behindSince));
    const unmerged = count(kept.map(({ writesSince }) => writesSince));
    const waiting = count([...this.#listed.values()]);
    const incomplete = count([...this.#incomplete.values()].map(({ since }) => since));
    const silentMs = now - (this.#backend.answeredAt ?? this.#startedAt);
    const isSilent = this.#backend.answeredAt === undefined || silentMs >= this.#timing.silentMs;
    const isOwed = Math.max(unstored.seconds, unmerged.seconds, waiting.seconds, incomplete.seconds) * 1000 >= this.#timing.owedMs;
    const why = this.#backend.refuses ? "backend-refuses" : isSilent ? "backend-silent" : isOwed ? "owed" : null;
    return {
      ok: why === null,
      why,
      documents: this.hocuspocus.getDocumentsCount(),
      connections: this.hocuspocus.getConnectionsCount(),
      unstored: unstored.many,
      oldestUnstoredSeconds: unstored.seconds,
      unmerged: unmerged.many,
      oldestUnmergedSeconds: unmerged.seconds,
      waiting: waiting.many,
      oldestWaitingSeconds: waiting.seconds,
      incomplete: incomplete.many,
      oldestIncompleteSeconds: incomplete.seconds,
      backendSilentSeconds: Math.floor(silentMs / 1000),
      backendRefuses: this.#backend.refuses,
    };
  }

  /** Store everything, for as long as `graceMs`, and then nothing more. Answers what could not be. */
  async finish(graceMs: number): Promise<string[]> {
    const endsAt = Date.now() + graceMs;
    this.#stage = "finishing";
    for (const { again } of this.#owed.values()) clearTimeout(again);
    this.#owed.clear();
    this.hocuspocus.closeConnections();
    // THE TIME IS UP WHEN IT IS UP, whatever is under way: a store waits for the backend longer
    // than whoever stops this process waits for it, and what is not stored must be said before.
    let end = () => {};
    const isOver = new Promise<"over">((resolve) => {
      const timer = setTimeout(() => resolve("over"), graceMs);
      end = () => clearTimeout(timer);
    });
    const finishOne = async (document: Document) => {
      while (this.#isUnstored(document)) {
        const store = document.saveMutex.runExclusive(() => this.#store(document)).then(() => true, () => false);
        const isStored = await Promise.race([store, isOver]);
        if (isStored === "over" || Date.now() >= endsAt) break;
        if (!isStored) await Promise.race([new Promise((resolve) => setTimeout(resolve, this.#timing.againMs / 2)), isOver]);
      }
      return this.#isUnstored(document) ? [document.name] : [];
    };
    const lost = (await Promise.all([...this.hocuspocus.documents.values()].map(finishOne))).flat();
    end();
    this.#stage = "finished";
    for (const document of this.hocuspocus.documents.values()) {
      clearTimeout(this.#keptOf(document).again);
      document.destroy();
    }
    return lost;
  }

  #keptOf(document: Document): Kept {
    const kept = this.#kept.get(document);
    if (kept === undefined) throw new Error(`${document.name} was never loaded`);
    return kept;
  }

  #isUnstored(document: Document): boolean {
    const { isOver, changes, settled, applied, relisted } = this.#keptOf(document);
    return !isOver && !(settled?.changes === changes && applied.size === 0 && relisted.size === 0);
  }

  /**
   * What the backend hands over is the document as it was stored and what waits
   * for it, read at one moment. A write is let go in the step that stores the
   * document that has it, so a write that waits is not in what was handed over.
   */
  async #load(document: Document): Promise<void> {
    const room = readRoom(document.name);
    const loader = randomUUID();
    const { state, seed, revision, updates, includes } = await this.#backend.load(room, loader);
    if (this.#stage === "finished") throw new Refusal("away");
    Y.applyUpdate(document, state === null ? buildSeed(room.name, seed ?? "") : decode(state));
    const kept: Kept = {
      changes: 0,
      applied: new Set(),
      // Whoever stored `state` may have ended before it was a version of the file.
      settled: state === null ? { changes: 0 } : undefined,
      revision,
      loader,
      isSuperseded: false,
      typedAt: 0,
      failures: 0,
      isOver: false,
      lists: 0,
      toldOf: 0,
      lacks: false,
      writes: new Map(),
      owes: false,
      made: new Set(),
      relisted: new Set(),
    };
    this.#kept.set(document, kept);
    document.on("update", (_update: Uint8Array, origin: unknown) => {
      kept.changes += 1;
      kept.behindSince ??= Date.now();
      if (isTyping(origin)) kept.typedAt = Date.now();
      this.#weigh(document);
    });
    this.#takeIn(document, { updates, includes }, 0);
  }

  /** Note since when a document is not whole, and say so once; forget it when it is whole. */
  #weigh(document: Document): void {
    if (isWhole(document)) {
      if (this.#incomplete.delete(document.name)) console.warn(`${document.name}: what was missing has come, and it is whole again`);
    } else if (!this.#incomplete.has(document.name)) {
      this.#incomplete.set(document.name, { since: Date.now(), missed: 0 });
      // The time of this line is when this process saw it, which is when it began only if the process was running then.
      console.warn(`${document.name}: an update in it rests on characters that are missing, as this process first saw now (it may have begun before this process started); no version is made of it until they come`);
    }
  }

  /**
   * SAY WHICH VERSION OF THE FILE A DOCUMENT HAS, AFTER THE CHARACTERS OF IT. A
   * page takes a version as one its document has only on this word, and saves
   * on top of it: said too early, a save would take out of the file what the
   * page had not got yet.
   *
   * It is said on the socket the document's updates go on, after they were all
   * put on it (`flush`: Hocuspocus holds updates back for a moment, and a
   * message like this one not). To everybody as it becomes known, or to one who
   * has just been brought up to the document.
   */
  #tell(document: Document, one?: { sendStateless: (payload: string) => void }): void {
    const { includes } = this.#kept.get(document) ?? {};
    if (includes === undefined || document.isDestroyed) return;
    const said = JSON.stringify({ includes });
    document.flush();
    if (one === undefined) document.broadcastStateless(said);
    else one.sendStateless(said);
  }

  /**
   * Take in a list of what waits, which was asked for as list number `asked`.
   *
   * EVERY UPDATE IN IT IS TAKEN IN, whether or not it was before: twice is the
   * same as once, and whether it was is not known by its place in any order.
   * Each is named to the backend until a store that named it is answered.
   *
   * A write is noted for `#merge`, once, unless it was made here already. One
   * that was noted and that this list lacks may be gone (`#forget`).
   * Answers how many updates there were. Everybody is told which version the
   * document has by now, if that is known and news (`#tell`).
   */
  #takeIn(document: Document, { updates, includes }: Listed, asked: number): number {
    const kept = this.#keptOf(document);
    let taken = 0;
    for (const row of updates) {
      const { key } = row;
      if (row.kind === "write") {
        const noted = kept.writes.get(key);
        if (kept.made.has(key)) kept.relisted.add(key);
        else if (noted !== undefined) noted.seenAt = Math.max(noted.seenAt, asked);
        else {
          kept.writes.set(key, { base: row.base, after: row.after, seenAt: asked, missedAt: -1, isUnknown: false });
          kept.writesSince ??= Date.now();
        }
        continue;
      }
      try {
        Y.applyUpdate(document, decode(row.update), MADE_HERE);
      } catch (problem) {
        // The text it goes with is a version of the file: nothing is lost by going on.
        console.error(`${document.name}: update ${key} can't be read, and is left out`, problem);
        kept.lacks = true;
      }
      kept.applied.add(key);
      taken += 1;
    }
    const listed = new Set(updates.map(({ key }) => key));
    for (const [key, noted] of kept.writes) {
      // The one that is being stored is let go by that store, and may be gone for that reason.
      if (listed.has(key) || key === kept.making?.key) continue;
      noted.missedAt = Math.max(noted.missedAt, asked);
      this.#forget(document, key);
    }
    // WHAT THE DOCUMENT HAS NOW is what the backend says a document with all of this list has,
    // unless a write is known here that is not made in it yet, whatever this list says of it,
    // or an update in it rests on something that is missing.
    // The newest list's word stands: also when it is of an older version, after the database was put back.
    this.#weigh(document);
    const isKnown = includes !== null && !kept.lacks && isWhole(document) && kept.writes.size === 0 && asked >= kept.toldOf;
    if (isKnown && (includes !== kept.includes || asked === 0)) {
      kept.includes = includes;
      kept.toldOf = asked;
      this.#tell(document);
    } else if (isKnown) kept.toldOf = asked;
    return taken;
  }

  /**
   * A WRITE THAT WAS NOTED IS FORGOTTEN ONLY ON TWO WORDS OF THE BACKEND: its
   * newest list has it no more, and it has no such versions of the file (404 to
   * `merge`). That is a database put back to before the write, under this
   * process. Whichever comes first, it waits for the other. Either alone is no
   * reason: a list lacks a write whose store was answered and not heard, and a
   * backend that only fails to answer still has it.
   *
   * Without this no store of the document would ask for a version again, for as
   * long as anybody had it open.
   */
  #forget(document: Document, key: string): boolean {
    const kept = this.#keptOf(document);
    const noted = kept.writes.get(key);
    if (noted === undefined || !noted.isUnknown || noted.missedAt <= noted.seenAt) return false;
    console.warn(`${document.name}: write ${key} waits no more and the backend has no such versions: forgotten`);
    kept.writes.delete(key);
    if (kept.writes.size === 0) kept.writesSince = undefined;
    kept.owes = true;
    kept.changes += 1;
    return true;
  }

  /** Merge the writes that wait, if that isn't going on already. It fails with the first that can't be now. */
  #merge(document: Document): Promise<void> {
    const kept = this.#keptOf(document);
    if (kept.writes.size === 0 && kept.merging === undefined) return Promise.resolve();
    kept.merging ??= this.#mergeAll(document, kept).finally(() => {
      kept.merging = undefined;
      // Which puts it down, if nobody has it open and nothing more is to be stored.
      this.#storeSoon(document, document.getConnectionsCount() === 0);
    });
    return kept.merging;
  }

  /**
   * A WRITE FROM OUTSIDE IS IN THE STORED DOCUMENT BEFORE IT IS IN ANYBODY'S. The
   * backend works out where the writer's change goes in the text as it is now
   * (`merge`), it is made in a copy, and the copy is stored with the word that
   * lets the write go (`wrote`), in one step. Only once that is answered is it
   * made in the document people have open. So a process that dies before that
   * step leaves the write waiting, and one that dies after it loads it: it is
   * never there twice, nor missing.
   *
   * The oldest first, each in the document as the one before left it. What is
   * typed meanwhile is stored as ever, and merges with the copy as typing does.
   */
  async #mergeAll(document: Document, kept: Kept): Promise<void> {
    // Not asked of Hocuspocus, which knows of a document only once it has loaded, and this begins as it does.
    const isOpen = () => this.#stage === "running" && !kept.isOver && !document.isDestroyed;
    while (kept.writes.size > 0 && isOpen()) {
      if (kept.making === undefined) {
        const [key, noted] = first(kept.writes) as [string, Noted];
        const { base, after } = noted;
        // The places the backend answers are in this text, which the copy says at this moment too.
        const text = this.#tidy(document).toString();
        const copy = new Y.Doc();
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
        const edits = await this.#backend.merge(readRoom(document.name), { text, base, after }).then(
          (answered) => ((noted.isUnknown = false), answered),
          (problem: unknown) => {
            noted.isUnknown = problem instanceof Refusal && problem.reason === "not-text";
            if (!this.#forget(document, key)) throw problem;
            return undefined;
          },
        );
        // Forgotten: on with the next. So is one that waits no more by now, which another made
        // while this asked (`#store`, after it was refused): its words are in the document.
        if (edits === undefined || !kept.writes.has(key)) continue;
        if (edits === null) console.warn(`${document.name}: write ${key} can't be read by the backend, and is let go`);
        else copy.transact(() => makeEdits(copy.getText(CONTENT), edits));
        if (!isOpen()) return;
        kept.making = { key, copy };
      }
      await document.saveMutex.runExclusive(() => this.#store(document));
      if (kept.making !== undefined) return;
    }
  }

  async #pull(room: string): Promise<void> {
    const document = this.hocuspocus.documents.get(room);
    if (document === undefined) {
      // To load it is to take in what waits, and to put it down is to store it.
      const connection = await this.hocuspocus.openDirectConnection(room, { user: "" });
      const loaded = connection.document as Document;
      this.#keptOf(loaded).changes += 1;
      await this.#merge(loaded).catch(() => undefined);
      return connection.disconnect();
    }
    // THE BACKEND HEARS THE DOCUMENT ONCE MORE, whatever waits: a save may have made the
    // file say less than the document does, and only the backend can tell. Counted
    // before anything is asked, so that a store begun from now on is that one, and
    // one that was under way is not.
    const kept = this.#keptOf(document);
    kept.changes += 1;
    kept.behindSince ??= Date.now();
    const asked = (kept.lists += 1);
    try {
      // Under no name: this only reads. Were it to say who has the document, a process that died
      // with this and a store under way could have the store taken after the next one loaded.
      const listed = await this.#backend.load(readRoom(room));
      // PUT DOWN MEANWHILE: this document is nobody's any more, and the room may have another
      // that says more. What was asked for is asked again, of whichever document it has now.
      // (Not while this process ends, and not of the same document: that would ask for ever.)
      if (document.isDestroyed) return this.#stage === "running" && this.hocuspocus.documents.get(room) !== document ? await this.#pull(room) : undefined;
      this.#takeIn(document, listed, asked);
    } finally {
      // Also when the backend didn't answer: the store is owed all the same, and is tried until it is made.
      this.#storeSoon(document);
    }
    await this.#merge(document).catch(() => undefined);
  }

  /** Take out of a document all that no file's text has, for everybody. Answers its text. */
  #tidy(document: Y.Doc): Y.Text {
    const text = document.getText(CONTENT);
    const how = { ...MADE_HERE, skipStoreHooks: true };
    const others = listOthers(document, text);
    if (others.length > 0) document.transact((transaction) => others.forEach((item) => item.delete(transaction)), how);
    // After that: a picture in the text takes up a place in it, and none in the string.
    const unstorable = [...text.toString().matchAll(UNSTORABLE)];
    const edits = unstorable.map(({ index, 0: one }) => ({ at: index, remove: one.length, insert: one === "\0" ? "\ufffd" : "\n" }));
    if (edits.length > 0) document.transact(() => makeEdits(text, edits), how);
    return text;
  }

  /** What the backend is to keep of a document: as it is, or as `copy` has it with a write from outside. */
  #describe(kept: Kept, document: Y.Doc): Pick<Store, "state" | "text" | "revision"> {
    const text = this.#tidy(document);
    // Later than any before it, of an earlier process too: the backend passes over what is older than it has.
    kept.revision = Math.max(kept.revision + 1, Date.now() * 1000);
    return { state: encode(Y.encodeStateAsUpdate(document)), text: text.toString(), revision: kept.revision };
  }

  async #store(document: Document): Promise<void> {
    const kept = this.#keptOf(document);
    // Hocuspocus destroys a document only after its last store, so one that is destroyed has nothing to say.
    if (this.#stage === "finished" || document.isDestroyed || (!this.#isUnstored(document) && kept.making === undefined)) return;
    clearTimeout(kept.again);
    kept.again = undefined;
    if (kept.isSuperseded) {
      // THE BACKEND TOOK ANOTHER FOR THE DOCUMENT'S LOADER: another loaded it, or its database
      // was put back to a day before this did. This process is alive and has the document, so
      // it says so, and stores. (One that died can't, which is the point of the name.)
      // BEFORE ANYTHING OF THE STORE IS SAID: what whoever loaded it meanwhile stored goes into
      // the document first, as what anybody typed does, and so into this store. Described
      // before, the store would be the newest without it, and could be a version without it.
      try {
        const claimed = (kept.lists += 1);
        // Under a new name: whatever this process still has on its way under the old one,
        // described before the other's document was taken in, is refused from here on too.
        kept.loader = randomUUID();
        const listed = await this.#backend.load(readRoom(document.name), kept.loader);
        if (document.isDestroyed) return;
        kept.isSuperseded = false;
        if (listed.state !== null) Y.applyUpdate(document, decode(listed.state), MADE_HERE);
        // A WRITE THAT WAITS NO MORE WAS MADE BY WHOEVER STORED THAT, and is in the document
        // now, in their characters. It is not made here again, and a copy that has it in
        // characters of its own is dropped: stored, the words would be there twice. (After the
        // database was put back to before the write, the file has it no more either.)
        const waits = new Set(listed.updates.map(({ key }) => key));
        for (const key of [...kept.writes.keys()]) {
          if (waits.has(key)) continue;
          kept.writes.delete(key);
          kept.made.add(key);
          if (kept.making?.key === key) kept.making = undefined;
        }
        if (kept.writes.size === 0) kept.writesSince = undefined;
        this.#takeIn(document, listed, claimed);
      } catch (problem) {
        return this.#failed(document, kept, problem);
      }
    }
    const { making } = kept;
    const isQuiet = this.#stage === "finishing" || document.getConnectionsCount() === 0 || Date.now() - kept.typedAt >= this.#timing.quietMs * 0.9;
    // With a write from outside, the copy that has it is stored, and all the document says besides:
    // what was typed since, and the updates that are named below.
    if (making !== undefined) Y.applyUpdate(making.copy, Y.encodeStateAsUpdate(document, Y.encodeStateVector(making.copy)));
    const absorbed = [...kept.applied];
    kept.owes = false;
    this.#weigh(document);
    // One write is let go by a store: the one this has now, or else one the document had already.
    const wrote = making?.key ?? first(kept.relisted) ?? null;
    const what: Store = {
      ...this.#describe(kept, making?.copy ?? document),
      // The backend makes no version while a write waits: it is not asked for one. Nor is one
      // wanted of a document that lacks what an update in it rests on: it would take the words of
      // whoever handed that in out of the file.
      quiet: isQuiet && kept.writes.size === 0 && isWhole(document),
      absorbed,
      wrote,
      loader: kept.loader,
    };
    const { changes } = kept;
    const startedAt = Date.now();
    try {
      // Counted as it is asked: after the list above, which it is newer than.
      const asked = (kept.lists += 1);
      const listed = await this.#backend.store(readRoom(document.name), what);
      const { updates } = listed;
      // Behind by what was typed while this was under way, if anything.
      kept.behindSince = kept.changes === changes ? undefined : startedAt;
      // What still waits is listed again, and is taken in and named again.
      for (const key of absorbed) kept.applied.delete(key);
      // A WRITE THAT IS STILL LISTED WAS NOT LET GO: the backend didn't take this store, and so the write is nowhere yet.
      const isLetGo = wrote !== null && !updates.some((row) => row.kind === "write" && row.key === wrote);
      if (isLetGo) kept.relisted.delete(wrote);
      if (making !== undefined && isLetGo) {
        kept.making = undefined;
        kept.writes.delete(making.key);
        if (kept.writes.size === 0) kept.writesSince = undefined;
        kept.made.add(making.key);
        if (kept.made.size > this.#remembered) kept.made.delete(first(kept.made) as string);
        // What the document says now is owed a version, whether or not this changes it.
        kept.changes += 1;
        Y.applyUpdate(document, Y.encodeStateAsUpdate(making.copy, Y.encodeStateVector(document)), MADE_HERE);
      }
      // With more to take in, the backend made no version of it: somebody's save is newer.
      const isAll = this.#takeIn(document, listed, asked) === 0;
      kept.settled = isQuiet && isAll ? { changes } : undefined;
      kept.failures = 0;
      if (!isQuiet || !isAll || isLetGo || kept.relisted.size > 0 || kept.owes) this.#storeSoon(document, isQuiet);
      if (kept.writes.size > 0) void this.#merge(document).catch(() => undefined);
    } catch (problem) {
      return this.#failed(document, kept, problem);
    }
  }

  /** A store that was not taken is tried again, later each time, unless the backend wants none of this document. */
  #failed(document: Document, kept: Kept, problem: unknown): void {
    kept.isSuperseded ||= problem instanceof Refusal && problem.reason === "superseded";
    if (problem instanceof Refusal && problem.reason !== "away" && problem.reason !== "superseded") return this.#end(document);
    kept.failures += 1;
    const wait = Math.min(this.#timing.longestAgainMs, this.#timing.againMs * 2 ** (kept.failures - 1));
    kept.again = setTimeout(() => this.#storeSoon(document, true), wait);
    throw problem;
  }

  /** Have it stored by Hocuspocus, which puts it down afterwards if nobody has it open. */
  #storeSoon(document: Document, now = false): void {
    // One that was put down was stored as it was: whatever is stored of its room now is another's to store.
    if (document.isDestroyed) return;
    if (this.hocuspocus.documents.get(document.name) !== document && now) return;
    void this.hocuspocus.storeDocumentHooks(
      document,
      {
        instance: this.hocuspocus,
        clientsCount: document.getConnectionsCount(),
        document,
        documentName: document.name,
        lastContext: MADE_HERE.context,
        lastTransactionOrigin: MADE_HERE,
      },
      now,
    );
  }

  /** The backend doesn't want it. Whoever is here goes on in the file's document as it is now. */
  #end(document: Document): void {
    console.warn(`${document.name}: the file has another document, or is no text any more`);
    const kept = this.#keptOf(document);
    this.#incomplete.delete(document.name);
    kept.isOver = true;
    kept.making = undefined;
    kept.writes.clear();
    kept.writesSince = undefined;
    this.close(document.name, null);
  }
}

const isTyping = (origin: unknown) => (origin as { source?: string } | null)?.source === "connection";
