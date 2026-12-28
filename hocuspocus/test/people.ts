/** What the tests are made with: a backend that keeps documents as the real one does, and browsers. */
import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";

import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";

import type { Edit, Store, Stored, Waiting } from "../src/backend.ts";
import { buildSeed, CONTENT } from "../src/seed.ts";
import { serve, type Service } from "../src/server.ts";
import { makeToken } from "../src/token.ts";

export const SECRET = "a secret of the tests";
export const ENTRY = "11111111-1111-4111-8111-111111111111";
export const NAME = "22222222-2222-4222-8222-22222222abcd";
export const ROOM = `${ENTRY}-${NAME}`;
const TIMING = { quietMs: 100, mostMs: 400, againMs: 50, longestAgainMs: 200 };

export const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
export const decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
export const textOf = (doc: Y.Doc) => doc.getText(CONTENT).toString();
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Until `is` holds, or fail saying `what`. */
export const until = async (what: string, is: () => boolean, ms = 5_000) => {
  for (const endsAt = Date.now() + ms; !is(); await wait(5)) if (Date.now() > endsAt) throw new Error(`never: ${what}`);
};

export class FakeBackend {
  state: string | null = null;
  revision = 0;
  text: string;
  readonly seed: string;
  readonly versions: string[] = [];
  readonly stores: Store[] = [];
  waiting: Waiting[] = [];
  /**
   * "away": it answers nothing; "locked": nor does it end the call; "other": the file has another document;
   * "deleted": the file is, so what is stored makes no version.
   */
  mood: "here" | "away" | "locked" | "other" | "deleted" = "here";
  /** How often it was asked anything. */
  asked = 0;
  /** Asked where a write goes: "fails": it can't say now; "gone": it can't read the write any more. */
  merging: "here" | "fails" | "gone" = "here";
  mergeMs = 0;
  merges = 0;
  /** As it has said where a write goes, before that is heard. */
  onMerge?: () => void;
  /** As it has kept a store, before that is heard. "silent": it never is. */
  onKept?: (store: Store) => "silent" | void;
  /** What each write from outside changed, by the version it made. */
  readonly #written = new Map<string, Edit>();
  #last = 0;
  #server: Server;

  constructor(seed = "one\n") {
    this.seed = this.text = seed;
    this.#server = createServer(async (request, response) => {
      const say = (status: number, body: unknown = {}) => response.writeHead(status).end(JSON.stringify(body));
      // Away is what it is as it is asked, not as it has heard all of the question.
      const isAway = this.mood === "away";
      const body = request.method === "GET" ? undefined : ((await json(request)) as Store);
      if (request.headers.authorization !== `Bearer ${SECRET}`) return say(401);
      this.asked += 1;
      if (isAway) return request.socket.destroy();
      while (this.mood === "locked") await wait(5);
      if (request.url === "/internal/documents/waiting") return say(200, this.waiting.length > 0 ? [{ entry: ENTRY, name: NAME }] : []);
      if (request.url === "/internal/merge") return this.#merge(body as unknown as { text: string; after: string }, say);
      if (this.mood === "other") return say(409);
      if (request.url !== `/internal/documents/${ENTRY}/${NAME}`) return say(404);
      if (body === undefined) return say(200, this.document);
      // One that is not newer stores nothing and lets nothing go.
      if (body.revision > this.revision && this.#keep(body) === "silent") return request.socket.destroy();
      return say(200, { updates: this.#beyond(body.absorbed) });
    });
  }

  /** Every write that waits, and the updates beyond `absorbed`. */
  #beyond = (absorbed: number | null) => this.waiting.filter((row) => row.kind === "write" || row.id > (absorbed ?? 0));

  /**
   * The one change a write made, where its place is in `text` now: after what
   * came before it in the text it was written in, as much of that as is still
   * there. `MERGE` of the real one is in `backend/wsfs/merge.py`.
   */
  async #merge({ text, after }: { text: string; after: string }, say: (status: number, body?: unknown) => unknown) {
    this.merges += 1;
    await wait(this.mergeMs);
    if (this.merging !== "here") return say(this.merging === "gone" ? 410 : 500);
    const { at, remove, insert, before } = this.#written.get(after) as Edit & { before: string };
    let place = 0;
    for (let length = at; length > 0 && place === 0; length -= 1) {
      const found = text.indexOf(before.slice(at - length, at));
      if (found >= 0) place = found + length;
    }
    const removed = before.slice(at, at + remove);
    this.onMerge?.();
    return say(200, { edits: [{ at: place, remove: text.startsWith(removed, place) ? remove : 0, insert }] });
  }

  /** What it answers a load, and says itself when it asks for a read. */
  get document(): Stored {
    return { state: this.state, seed: this.state === null ? this.seed : null, revision: this.revision, updates: this.waiting };
  }

  /** `absorbed` lets updates go, `wrote` one write, and no version is made while anything still waits. */
  #keep(store: Store) {
    this.stores.push(store);
    this.state = store.state;
    this.revision = store.revision;
    this.waiting = this.waiting.filter((row) => (row.kind === "write" ? row.id !== store.wrote : row.id > (store.absorbed ?? 0)));
    if (this.mood !== "deleted" && store.quiet && this.waiting.length === 0 && store.text !== this.text) {
      this.text = store.text;
      this.versions.push(store.text);
    }
    return this.onKept?.(store);
  }

  /** What a process stored and didn't live to make a version of. */
  keepUnfinished(store: Omit<Store, "quiet" | "wrote">) {
    this.#keep({ ...store, quiet: false, wrote: null });
  }

  /** What a browser gives it with a save. */
  handIn(update: Uint8Array) {
    this.waiting.push({ id: (this.#last += 1), kind: "update", update: encode(update) });
  }

  /** Somebody writes the file without having it open: it says that at once, and its document does not yet. */
  write(at: number, insert: string, remove = 0) {
    const [base, after] = [`version ${this.#last}`, `version ${this.#last + 1}`];
    this.#written.set(after, { at, remove, insert, before: this.text } as Edit);
    this.text = this.text.slice(0, at) + insert + this.text.slice(at + remove);
    this.waiting.push({ id: (this.#last += 1), kind: "write", base, after });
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

type Joining = { doc?: Y.Doc; write?: boolean; exp?: number; room?: string };

export class World {
  service!: Service;
  readonly backend = new FakeBackend();
  readonly #leave: (() => void)[] = [];
  #url = "";

  start = async () => {
    this.#url = await this.backend.start();
    await this.serve(0);
    return this;
  };
  serve = async (port: number, sweepMs = 60_000) => {
    this.service = await serve({ port, secret: SECRET, backendUrl: this.#url, timing: TIMING, sweepMs });
  };

  /** Somebody opens the file, with what their computer kept of it (`doc`). */
  join = (user: string, { doc = new Y.Doc(), write = true, exp = Date.now() / 1000 + 60, room = ROOM }: Joining = {}) => {
    const socket = new HocuspocusProviderWebsocket({ url: `ws://localhost:${this.service.port}`, delay: 50, minDelay: 0, maxDelay: 100, jitter: false });
    const refused: string[] = [];
    const closed: string[] = [];
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: room,
      document: doc,
      token: () => makeToken(SECRET, { room, user, write, exp }),
      onAuthenticationFailed: ({ reason }) => {
        refused.push(reason);
        // The provider doesn't ask again by itself.
        if (reason === "away") setTimeout(() => void provider.authenticate(), 50);
      },
      onClose: ({ event }) => void closed.push(event.reason),
    });
    provider.attach();
    const leave = () => {
      provider.destroy();
      socket.destroy();
    };
    this.#leave.push(leave);
    return {
      doc, provider, refused, closed, leave,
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
    this.backend.mood = "here";
    await this.service.stop(300);
    this.backend.stop();
  };
}
