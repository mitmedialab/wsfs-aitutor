/** What the tests are made with: a backend that keeps documents as the real one does, and browsers. */
import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";

import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";

import type { Store, Stored, Waiting } from "../src/backend.ts";
import { buildSeed, CONTENT } from "../src/seed.ts";
import { serve, type Service } from "../src/server.ts";
import { makeToken } from "../src/token.ts";

export const SECRET = "a secret of the tests";
export const ENTRY = "11111111-1111-4111-8111-111111111111";
export const NAME = "22222222-2222-4222-8222-22222222abcd";
export const ROOM = `${ENTRY}-${NAME}`;
const TIMING = { quietMs: 100, mostMs: 400, againMs: 50, longestAgainMs: 200, heldMs: 200 };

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
  readonly versions: { text: string; user: string | null }[] = [];
  readonly stores: Store[] = [];
  waiting: Waiting[] = [];
  /**
   * "away": it answers nothing; "locked": nor does it end the call; "other": the file has another document;
   * "deleted": the file is, so what is stored makes no version.
   */
  mood: "here" | "away" | "locked" | "other" | "deleted" = "here";
  /** How often it was asked anything. */
  asked = 0;
  #last = 0;
  #server: Server;

  constructor(seed = "one\n") {
    this.seed = this.text = seed;
    this.#server = createServer(async (request, response) => {
      const say = (status: number, body: unknown = {}) => response.writeHead(status).end(JSON.stringify(body));
      const body = request.method === "PUT" ? ((await json(request)) as Store) : undefined;
      if (request.headers.authorization !== `Bearer ${SECRET}`) return say(401);
      this.asked += 1;
      if (this.mood === "away") return request.socket.destroy();
      while (this.mood === "locked") await wait(5);
      if (request.url === "/internal/documents/waiting") return say(200, this.waiting.length > 0 ? [{ entry: ENTRY, name: NAME }] : []);
      if (this.mood === "other") return say(409);
      if (request.url !== `/internal/documents/${ENTRY}/${NAME}`) return say(404);
      if (body === undefined) return say(200, this.document);
      const updates = this.waiting.filter(({ id }) => id > (body.absorbed ?? 0));
      if (body.revision > this.revision) this.#keep(body, updates);
      return say(200, { updates });
    });
  }

  /** What it answers a load, and says itself when it asks for a read. */
  get document(): Stored {
    return { state: this.state, seed: this.state === null ? this.seed : null, revision: this.revision, updates: this.waiting };
  }

  #keep(store: Store, updates: Waiting[]) {
    this.stores.push(store);
    this.state = store.state;
    this.revision = store.revision;
    this.waiting = updates;
    if (this.mood !== "deleted" && store.quiet && updates.length === 0 && store.text !== this.text) {
      this.text = store.text;
      this.versions.push({ text: store.text, user: store.user });
    }
  }

  /** What `edit` answered, which it keeps in the transaction it asked in. */
  keepEdit(edited: Omit<Store, "quiet" | "user">) {
    const updates = this.waiting.filter(({ id }) => id > (edited.absorbed ?? 0));
    if (edited.revision > this.revision) this.#keep({ ...edited, quiet: false, user: null }, updates);
  }

  /** What a browser gives it with a save. */
  handIn(update: Uint8Array, user = "somebody") {
    this.waiting.push({ id: (this.#last += 1), update: encode(update), user });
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
