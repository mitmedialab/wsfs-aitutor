/** What the tests are made with: a backend that keeps documents as the real one does, and browsers. */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";

import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";

import type { Edit, Store, Waiting } from "../src/backend.ts";
import { buildSeed, CONTENT } from "../src/seed.ts";
import { serve, type Service } from "../src/server.ts";
import { makeToken } from "../src/token.ts";

export const SECRET = "a secret of the tests";
export const ENTRY = "11111111-1111-4111-8111-111111111111";
export const NAME = "22222222-2222-4222-8222-22222222abcd";
export const ROOM = `${ENTRY}-${NAME}`;
const TIMING = { quietMs: 100, mostMs: 400, againMs: 50, longestAgainMs: 200, silentMs: 600, owedMs: 2_000 };

export const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
export const decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
export const textOf = (doc: Y.Doc) => doc.getText(CONTENT).toString();
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Until `is` holds, or fail saying `what`. */
export const until = async (what: string, is: () => boolean | Promise<boolean>, ms = 5_000) => {
  for (const endsAt = Date.now() + ms; !(await is()); await wait(5)) if (Date.now() > endsAt) throw new Error(`never: ${what}`);
};

type Row = Waiting & { id: number; at: number };
/** All of it at one moment, to put it back to. */
type Day = Pick<FakeBackend, "state" | "revision" | "text" | "head" | "owedSince" | "waiting" | "loader"> & { last: number };

export class FakeBackend {
  state: string | null = null;
  revision = 0;
  /** Who loaded the document last, by the name they gave: only they may store it. */
  loader: string | null = null;
  /** The stores it refused because another had loaded the document since. */
  superseded = 0;
  /** How often it was asked for the document under a name. */
  claims = 0;
  /** What the file says, and the version that is. */
  text: string;
  head: string = randomUUID();
  /** Since when its document is owed a look: something was saved or written, or stored while somebody typed. */
  owedSince: number | null = null;
  readonly seed: string;
  readonly versions: string[] = [];
  readonly stores: Store[] = [];
  /** Every question it was asked and didn't refuse, as "PUT", "GET", "waiting" or "merge". */
  readonly asks: string[] = [];
  waiting: Row[] = [];
  /**
   * - "away": it ends the call without a word;
   * - "busy": it answers 503, as while it restarts behind a proxy;
   * - "stranger": something on the way answers for it, 403 and a page;
   * - "silent": it never answers, and whoever asks gives up;
   * - "locked": it answers once it is anything else;
   * - "refuses": it answers 401, as with another secret;
   * - "other": the file has another document;
   * - "deleted": the file is, so what is stored makes no version.
   * - "damaged": the file's starting text can't be read, so its document can't begin: 404, and it waits for good;
   */
  mood: "here" | "away" | "busy" | "silent" | "locked" | "refuses" | "other" | "deleted" | "stranger" | "damaged" = "here";
  /** While "locked": the one kind of question that waits ("PUT"), if not all do. */
  lockedFor?: string;
  /** How often it was asked anything. */
  asked = 0;
  /** How old what waits is before `waiting` lists its document: the host was told of it, and may be on its way. */
  missedMs = 150;
  /**
   * Asked where a write goes: "fails": it can't say now; "gone": it can't read the write any more;
   * "unknown": it has no such versions of this file.
   */
  merging: "here" | "fails" | "gone" | "unknown" = "here";
  mergeMs = 0;
  merges = 0;
  /** What it was asked about each write, and what it last answered `waiting`. */
  readonly merged: unknown[] = [];
  listed: unknown[] = [];
  /** As it has said where a write goes, before that is heard. */
  onMerge?: () => void | Promise<void>;
  /** As it has read what it answers a load, before that is heard. */
  onLoad?: () => void | Promise<void>;
  /** What it last answered when asked where a write goes. */
  answeredMerge?: unknown;
  /**
   * Other files of text with a document, by the path they are asked for at:
   * each says "other\n", has nothing waiting, and is owed a store until one
   * comes that is quiet.
   */
  readonly others = new Map<string, { room: string; stores: Store[]; isOwed: boolean }>();
  /** As a store that is newer comes: "stale" has it taken for one that is not. */
  onStore?: (store: Store) => "stale" | void;
  /** As it has kept a store, before that is heard. "silent": it never is. */
  onKept?: (store: Store) => "silent" | void;
  /** What each write from outside changed, by the version it made. */
  readonly #written = new Map<string, Edit & { before: string }>();
  #last = 0;
  #server: Server;

  constructor(seed = "one\n") {
    this.seed = this.text = seed;
    this.#server = createServer(async (request, response) => {
      const say = (status: number, body: unknown = {}) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      // Its mood is what it is as it is asked, not as it has heard all of the question.
      const { mood } = this;
      const body = request.method === "GET" ? undefined : ((await json(request)) as Store);
      if (request.headers.authorization !== `Bearer ${SECRET}` || mood === "refuses") return say(401);
      this.asked += 1;
      if (mood === "away") return request.socket.destroy();
      if (mood === "busy") return say(503);
      // Something on the way that is not the backend: a proxy, a page that asks for a sign-in.
      if (mood === "stranger") return response.writeHead(403, { "content-type": "text/html" }).end("<html><body>Forbidden</body></html>");
      if (mood === "silent") return;
      while (this.mood === "locked" && (this.lockedFor ?? request.method) === request.method) await wait(5);
      if (request.url === "/internal/documents/waiting") {
        this.asks.push("waiting");
        const since = new Date(Math.min(Date.now(), this.#since)).toISOString();
        const others = [...this.others.values()].filter(({ isOwed }) => isOwed).map(({ room }) => ({ entry: ENTRY, name: room.slice(ENTRY.length + 1), since }));
        this.listed = [...(this.isWaiting ? [{ entry: ENTRY, name: NAME, since }] : []), ...others];
        return say(200, this.listed);
      }
      if (request.url === "/internal/merge") {
        this.merged.push(body);
        return this.#merge(body as unknown as { text: string; after: string }, say);
      }
      if (this.mood === "other") return say(409, { detail: "the file has another document" });
      if (mood === "damaged" && (request.url ?? "").startsWith(`/internal/documents/${ENTRY}/${NAME}`)) return say(404, { detail: "its document can't begin: its starting text can't be read" });
      const { pathname, searchParams } = new URL(request.url ?? "", "http://backend");
      const other = this.others.get(pathname);
      if (other !== undefined) {
        if (body === undefined) return say(200, { state: null, seed: "other\n", revision: 0, updates: [], includes: null });
        other.stores.push(body);
        other.isOwed &&= !body.quiet;
        return say(200, { updates: [], includes: null });
      }
      if (pathname !== `/internal/documents/${ENTRY}/${NAME}`) return say(404, { detail: "no such file of text" });
      this.asks.push(request.method as string);
      if (body === undefined) {
        // Asked under no name, it only reads.
        this.loader = searchParams.get("loader") ?? this.loader;
        this.claims += searchParams.has("loader") ? 1 : 0;
        const { document } = this;
        await this.onLoad?.();
        return say(200, document);
      }
      // Only of whoever loaded it last, before anything else is asked of the store.
      if (body.loader !== this.loader) return (this.superseded += 1), say(412, { detail: "another host has loaded the document since" });
      // One that is not newer stores nothing and lets nothing go.
      const isNewer = body.revision > this.revision && this.onStore?.(body) !== "stale";
      if (isNewer && this.#keep(body) === "silent") return request.socket.destroy();
      return say(200, { updates: this.#rows, includes: this.includes });
    });
  }

  /** What waits as the host is told it: with nothing of this model's own. */
  get #rows(): object[] {
    return this.waiting.map(({ at: _, ...row }) => ({ update: null, base: null, after: null, ...row }));
  }

  /**
   * Whether `waiting` lists the document: something has waited for it, or it
   * has been owed a look, for longer than the host takes when it is told.
   */
  get isWaiting(): boolean {
    return this.#since <= Date.now() - this.missedMs;
  }
  get #since(): number {
    return Math.min(this.owedSince ?? Infinity, ...this.waiting.map(({ at }) => at));
  }

  /**
   * The one change a write made, where its place is in `text` now: after what
   * came before it in the text it was written in, as much of that as is still
   * there. `MERGE` of the real one is in `backend/wsfs/merge.py`.
   */
  async #merge({ text, after }: { text: string; after: string }, say: (status: number, body?: unknown) => unknown) {
    this.merges += 1;
    this.asks.push("merge");
    await wait(this.mergeMs);
    if (this.merging !== "here") return say({ gone: 410, unknown: 404, fails: 500 }[this.merging]);
    const { at, remove, insert, before } = this.#written.get(after) as Edit & { before: string };
    let place = 0;
    for (let length = at; length > 0 && place === 0; length -= 1) {
      const found = text.indexOf(before.slice(at - length, at));
      if (found >= 0) place = found + length;
    }
    const removed = before.slice(at, at + remove);
    await this.onMerge?.();
    this.answeredMerge = { edits: [{ at: place, remove: text.startsWith(removed, place) ? remove : 0, insert }] };
    return say(200, this.answeredMerge);
  }

  /** What it answers a load. */
  get document(): object {
    const { state, revision, includes } = this;
    return { state, seed: state === null ? this.seed : null, revision, updates: this.#rows, includes };
  }

  /**
   * The newest version that a document has which has all that was stored and
   * every update that waits: the one the oldest write that waits replaced, or
   * else what the file says.
   */
  get includes(): string | null {
    // A file that is deleted says nothing.
    if (this.mood === "deleted") return null;
    const [oldest] = this.waiting.filter((row) => row.kind === "write");
    return oldest === undefined ? this.head : (oldest as unknown as { base: string }).base;
  }

  /**
   * `absorbed` lets go the updates it names and `wrote` the one write, both by
   * key and nothing by its place in the order. No version is made while
   * anything still waits.
   */
  #keep(store: Store) {
    this.stores.push(store);
    this.state = store.state;
    this.revision = store.revision;
    this.waiting = this.waiting.filter((row) => (row.kind === "write" ? row.key !== store.wrote : !store.absorbed.includes(row.key)));
    if (!store.quiet) this.owedSince = Date.now();
    else if (this.mood !== "deleted" && this.waiting.length === 0) {
      this.owedSince = null;
      if (store.text !== this.text) this.head = randomUUID();
      if (store.text !== this.text) this.versions.push((this.text = store.text));
    }
    return this.onKept?.(store);
  }

  /** What a process stored and didn't live to make a version of. */
  keepUnfinished(store: Pick<Store, "state" | "text" | "revision">) {
    this.#keep({ ...store, quiet: false, absorbed: [], wrote: null, loader: this.loader ?? "" });
  }

  /** What a browser gives it with a save. Answers the key of what waits now. */
  handIn(update: Uint8Array): string {
    const key = randomUUID();
    this.waiting.push({ id: (this.#last += 1), key, at: Date.now(), kind: "update", update: encode(update) });
    this.owedSince ??= Date.now();
    return key;
  }

  /** Somebody writes the file without having it open: it says that at once, and its document does not yet. */
  write(at: number, insert: string, remove = 0): string {
    const [key, base, after] = [randomUUID(), this.head, randomUUID()];
    this.head = after;
    this.#written.set(after, { at, remove, insert, before: this.text });
    this.text = this.text.slice(0, at) + insert + this.text.slice(at + remove);
    this.waiting.push({ id: (this.#last += 1), key, at: Date.now(), kind: "write", base, after });
    this.owedSince ??= Date.now();
    return key;
  }

  /** One more file that is owed a store. Answers its room. */
  addOther(): string {
    const room = `${ENTRY}-${randomUUID()}`;
    this.others.set(`/internal/documents/${ENTRY}/${room.slice(ENTRY.length + 1)}`, { room, stores: [], isOwed: true });
    return room;
  }

  /** A save from a screen that lacked something makes the file say `text`: nothing is handed in that its document lacks. */
  saveOver(text: string) {
    this.text = text;
    this.head = randomUUID();
    this.owedSince ??= Date.now();
  }

  /**
   * Its database as it is now, to be put back to later (`restore`): what
   * waited then waits again, and what is handed in after that gets the ids
   * that were given out since, to something else.
   */
  get day(): Day {
    const { state, revision, text, head, owedSince, loader } = this;
    return { state, revision, text, head, owedSince, loader, waiting: [...this.waiting], last: this.#last };
  }
  restore({ last, ...day }: Day) {
    Object.assign(this, day, { waiting: [...day.waiting] });
    this.#last = last;
  }

  /** What the document it keeps says. */
  get kept(): string {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, this.state === null ? buildSeed(NAME, this.seed) : decode(this.state));
    return textOf(doc);
  }

  start = async () => {
    await new Promise<void>((resolve) => this.#server.listen(0, resolve));
    return `http://localhost:${(this.#server.address() as { port: number }).port}`;
  };
  stop = () => {
    this.#server.close();
    this.#server.closeAllConnections();
  };
}

type Joining = { doc?: Y.Doc; write?: boolean; exp?: number; room?: string; tokenFor?: string };

export class World {
  service!: Service;
  readonly backend = new FakeBackend();
  readonly #leave: (() => void)[] = [];
  #url = "";
  get backendUrl(): string {
    return this.#url;
  }

  start = async () => {
    this.#url = await this.backend.start();
    await this.serve(0);
    return this;
  };
  /** How many writes it remembers having made in a document, if not as many as ever. */
  remembered?: number;
  serve = async (port: number, sweepMs = 60_000) => {
    const { remembered } = this;
    this.service = await serve({ port, secret: SECRET, backendUrl: this.#url, timing: TIMING, sweepMs, awayMs: 100, answerMs: 800, remembered });
  };

  /** Somebody opens the file, with what their computer kept of it (`doc`). */
  join = (user: string, { doc = new Y.Doc(), write = true, exp = Date.now() / 1000 + 60, room = ROOM, tokenFor = room }: Joining = {}) => {
    const socket = new HocuspocusProviderWebsocket({ url: `ws://localhost:${this.service.port}`, delay: 50, minDelay: 0, maxDelay: 100, jitter: false });
    const refused: string[] = [];
    const closed: string[] = [];
    // What came from the service, in the order it came: "update" for what goes into the document.
    const heard: string[] = [];
    doc.on("update", (_update: Uint8Array, origin: unknown) => void (origin === provider && heard.push("update")));
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: room,
      document: doc,
      token: () => makeToken(SECRET, { room: tokenFor, user, write, exp }),
      onAuthenticationFailed: ({ reason }) => {
        refused.push(reason);
        // The provider doesn't ask again by itself.
        if (reason === "away") setTimeout(() => void provider.authenticate(), 50);
      },
      onClose: ({ event }) => void closed.push(event.reason),
      onStateless: ({ payload }) => void heard.push(payload),
    });
    provider.attach();
    const leave = () => {
      provider.destroy();
      socket.destroy();
    };
    this.#leave.push(leave);
    return {
      doc, provider, refused, closed, heard, leave,
      type: (at: number, what: string) => doc.getText(CONTENT).insert(at, what),
      text: () => textOf(doc),
      isSent: () => provider.synced && !provider.hasUnsyncedChanges,
    };
  };

  /** What the backend asks. */
  ask = async (what: string, body: unknown = {}, { room = ROOM, secret = SECRET } = {}) => {
    const answer = await fetch(`http://localhost:${this.service.port}/documents/${room}/${what}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return { status: answer.status, said: (await answer.json()) as any };
  };

  get loaded() {
    return this.service.documents.hocuspocus.documents.size;
  }

  stop = async () => {
    for (const leave of this.#leave) leave();
    // Whatever a test that failed left it as.
    Object.assign(this.backend, { mood: "here", onKept: undefined, onStore: undefined, onLoad: undefined, onMerge: undefined });
    await this.service.stop(300);
    this.backend.stop();
  };
}
