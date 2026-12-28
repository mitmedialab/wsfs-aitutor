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
 */
import { Hocuspocus, type Document } from "@hocuspocus/server";
import * as Y from "yjs";

import { Refusal, readRoom, type Backend, type Edit, type Store, type Waiting, type Write } from "./backend.ts";
import { buildSeed, CONTENT } from "./seed.ts";
import { readToken } from "./token.ts";

export type Timing = {
  /** How long nobody types before it is stored, and how long they may go on before it is all the same. */
  quietMs: number;
  mostMs: number;
  /** After a store that failed, the next try: twice as long each time, up to the longest. */
  againMs: number;
  longestAgainMs: number;
};
export const TIMING: Timing = { quietMs: 1_000, mostMs: 5_000, againMs: 1_000, longestAgainMs: 30_000 };

/** What is known of a document beside what is in it. */
type Kept = {
  /** How often it changed, or its file did (`pull`). */
  changes: number;
  /** The last update of what waited that is in it. */
  absorbed: number | null;
  /**
   * What it was when the backend last took it as all there is: stored as `quiet`,
   * with nothing waiting. It is unstored whenever it is anything else than that.
   */
  settled?: { changes: number; absorbed: number | null };
  revision: number;
  /** When somebody who has it open last typed. */
  typedAt: number;
  /** Since when it says something that the backend was not given, if it does. */
  behindSince?: number;
  /** After a store that failed: how many have in a row, and the next try. */
  failures: number;
  again?: NodeJS.Timeout;
  /** The backend has another document for the file, or none: nothing of this one is wanted. */
  isOver: boolean;
  /** The writes from outside that wait to be merged into it, by their ids, and the last one that was. */
  writes: Map<number, Write>;
  written: number;
  /**
   * The oldest of `writes`, made in a copy of the document. It is in nobody's
   * document until the backend has answered that it stored that copy.
   */
  making?: { id: number; copy: Y.Doc };
  /** The merging of `writes`, while it goes on: one at a time. */
  merging?: Promise<void>;
};

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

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

export class LiveDocuments {
  readonly hocuspocus: Hocuspocus<Context>;
  readonly #backend: Backend;
  readonly #timing: Timing;
  readonly #kept = new WeakMap<Document, Kept>();
  readonly #pulling = new Map<string, Promise<void>>();
  /** "finishing": nobody types any more. "finished": nothing is stored any more, for the next process may have the documents. */
  #stage: "running" | "finishing" | "finished" = "running";

  constructor(backend: Backend, secret: string, timing = TIMING) {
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
   * its document, merge what was written from outside, and store it, once. One at a time for each, and whoever asks
   * meanwhile has it done once more, for what came after.
   */
  pull(room: string): Promise<void> {
    const before = this.#pulling.get(room) ?? Promise.resolve();
    const pulling = before.catch(() => undefined).then(() => this.#pull(room));
    this.#pulling.set(room, pulling);
    const forget = () => void (this.#pulling.get(room) === pulling && this.#pulling.delete(room));
    pulling.then(forget, forget);
    return pulling;
  }

  /** Take in everything that waits. */
  async sweep(): Promise<void> {
    for (const { entry, name } of await this.#backend.waiting()) await this.pull(`${entry}-${name}`).catch(() => undefined);
  }

  /** Disconnect one person, whose access changed, or everybody. They may ask to come back. */
  close(room: string, user: string | null): void {
    const document = this.hocuspocus.documents.get(room);
    for (const connection of document?.getConnections() ?? [])
      if (user === null || connection.context.user === user)
        connection.close({ code: 4403, reason: user === null ? "document-over" : "access-changed" });
  }

  /** For whoever looks after this service. A number of seconds that grows is a document whose storing fails. */
  say(): { documents: number; connections: number; unstored: number; oldestUnstoredSeconds: number } {
    const since = [...this.hocuspocus.documents.values()].flatMap((document) => {
      const kept = this.#kept.get(document);
      return kept === undefined || kept.isOver || kept.behindSince === undefined ? [] : [kept.behindSince];
    });
    return {
      documents: this.hocuspocus.getDocumentsCount(),
      connections: this.hocuspocus.getConnectionsCount(),
      unstored: since.length,
      oldestUnstoredSeconds: Math.floor((Date.now() - Math.min(Date.now(), ...since)) / 1000),
    };
  }

  /** Store everything, for as long as `graceMs`, and then nothing more. Answers what could not be. */
  async finish(graceMs: number): Promise<string[]> {
    const endsAt = Date.now() + graceMs;
    this.#stage = "finishing";
    this.hocuspocus.closeConnections();
    const finishOne = async (document: Document) => {
      while (this.#isUnstored(document)) {
        const isStored = await document.saveMutex.runExclusive(() => this.#store(document)).then(() => true, () => false);
        if (Date.now() >= endsAt) break;
        if (!isStored) await new Promise((resolve) => setTimeout(resolve, this.#timing.againMs / 2));
      }
      return this.#isUnstored(document) ? [document.name] : [];
    };
    const lost = (await Promise.all([...this.hocuspocus.documents.values()].map(finishOne))).flat();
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
    const { isOver, changes, absorbed, settled } = this.#keptOf(document);
    return !isOver && !(settled?.changes === changes && settled.absorbed === absorbed);
  }

  async #load(document: Document): Promise<void> {
    const room = readRoom(document.name);
    const { state, seed, revision, updates } = await this.#backend.load(room);
    if (this.#stage === "finished") throw new Refusal("away");
    Y.applyUpdate(document, state === null ? buildSeed(room.name, seed ?? "") : decode(state));
    const kept: Kept = {
      // Whoever stored `state` may have ended before it was a version of the file.
      changes: 0, absorbed: null, settled: state === null ? { changes: 0, absorbed: null } : undefined, revision, typedAt: 0, failures: 0, isOver: false, writes: new Map(), written: 0,
    };
    this.#kept.set(document, kept);
    document.on("update", (_update: Uint8Array, origin: unknown) => {
      kept.changes += 1;
      kept.behindSince ??= Date.now();
      if (isTyping(origin)) kept.typedAt = Date.now();
    });
    this.#takeIn(document, updates);
  }

  /**
   * Take in the updates that wait, and note the writes, which `#merge` sees to.
   * The backend lists a write every time until it is let go: one is noted once.
   * Answers how many updates were new.
   */
  #takeIn(document: Document, waiting: Waiting[]): number {
    const kept = this.#keptOf(document);
    let taken = 0;
    for (const row of waiting) {
      const { id } = row;
      if (row.kind === "write") {
        if (id > kept.written && !kept.writes.has(id)) kept.writes.set(id, { base: row.base, after: row.after });
        continue;
      }
      if (kept.absorbed !== null && id <= kept.absorbed) continue;
      try {
        Y.applyUpdate(document, decode(row.update), MADE_HERE);
      } catch (problem) {
        // The text it goes with is a version of the file: nothing is lost by going on.
        console.error(`${document.name}: update ${id} can't be read, and is left out`, problem);
      }
      kept.absorbed = id;
      taken += 1;
    }
    return taken;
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
    const isOpen = () => this.#stage === "running" && !kept.isOver && this.hocuspocus.documents.get(document.name) === document;
    while (kept.writes.size > 0 && isOpen()) {
      if (kept.making === undefined) {
        const id = Math.min(...kept.writes.keys());
        const { base, after } = kept.writes.get(id) as Write;
        // The places the backend answers are in this text, which the copy says at this moment too.
        const text = this.#tidy(document).toString();
        const copy = new Y.Doc();
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
        const edits = await this.#backend.merge(readRoom(document.name), { text, base, after });
        if (edits === null) console.warn(`${document.name}: write ${id} can't be read by the backend, and is let go`);
        else copy.transact(() => makeEdits(copy.getText(CONTENT), edits));
        if (!isOpen()) return;
        kept.making = { id, copy };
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
    this.#keptOf(document).changes += 1;
    this.#takeIn(document, (await this.#backend.load(readRoom(room))).updates);
    this.#storeSoon(document);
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
  #describe(kept: Kept, document: Y.Doc): Omit<Store, "quiet" | "wrote"> {
    const text = this.#tidy(document);
    // Later than any before it, of an earlier process too: the backend passes over what is older than it has.
    kept.revision = Math.max(kept.revision + 1, Date.now() * 1000);
    return {
      state: encode(Y.encodeStateAsUpdate(document)),
      text: text.toString(),
      revision: kept.revision,
      absorbed: kept.absorbed,
    };
  }

  async #store(document: Document): Promise<void> {
    const kept = this.#keptOf(document);
    const { making } = kept;
    if (this.#stage === "finished" || (!this.#isUnstored(document) && making === undefined)) return;
    clearTimeout(kept.again);
    kept.again = undefined;
    const isQuiet = this.#stage === "finishing" || document.getConnectionsCount() === 0 || Date.now() - kept.typedAt >= this.#timing.quietMs * 0.9;
    // With a write from outside, the copy that has it is stored, and all the document says besides.
    if (making !== undefined) Y.applyUpdate(making.copy, Y.encodeStateAsUpdate(document, Y.encodeStateVector(making.copy)));
    // The backend makes no version while a write waits: it is not asked for one.
    const what = { ...this.#describe(kept, making?.copy ?? document), quiet: isQuiet && kept.writes.size === 0, wrote: making?.id ?? null };
    const { changes } = kept;
    const startedAt = Date.now();
    try {
      const { updates } = await this.#backend.store(readRoom(document.name), what);
      // Behind by what was typed while this was under way, if anything.
      kept.behindSince = kept.changes === changes ? undefined : startedAt;
      // Still waiting: the backend didn't take this store, and so the write is nowhere yet.
      const isWritten = making !== undefined && !updates.some(({ id, kind }) => kind === "write" && id === making.id);
      if (making !== undefined && isWritten) {
        kept.making = undefined;
        kept.writes.delete(making.id);
        kept.written = making.id;
        // What the document says now is owed a version, whether or not this changes it.
        kept.changes += 1;
        Y.applyUpdate(document, Y.encodeStateAsUpdate(making.copy, Y.encodeStateVector(document)), MADE_HERE);
      }
      // With more to take in, the backend made no version of it: somebody's save is newer.
      const isAll = this.#takeIn(document, updates) === 0;
      kept.settled = isQuiet && isAll ? { changes, absorbed: what.absorbed } : undefined;
      kept.failures = 0;
      if (!isQuiet || !isAll || isWritten) this.#storeSoon(document, isQuiet);
      if (kept.writes.size > 0) void this.#merge(document).catch(() => undefined);
    } catch (problem) {
      if (problem instanceof Refusal && problem.reason !== "away") return this.#end(document);
      kept.failures += 1;
      const wait = Math.min(this.#timing.longestAgainMs, this.#timing.againMs * 2 ** (kept.failures - 1));
      kept.again = setTimeout(() => this.#storeSoon(document, true), wait);
      throw problem;
    }
  }

  /** Have it stored by Hocuspocus, which puts it down afterwards if nobody has it open. */
  #storeSoon(document: Document, now = false): void {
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
    kept.isOver = true;
    kept.making = undefined;
    kept.writes.clear();
    this.close(document.name, null);
  }
}

const isTyping = (origin: unknown) => (origin as { source?: string } | null)?.source === "connection";
