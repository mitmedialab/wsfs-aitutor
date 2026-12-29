/** The one port of this service: browsers' websockets, and what the backend asks. */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { json } from "node:stream/consumers";

import crossws from "crossws/adapters/node";

import { Backend, Refusal } from "./backend.ts";
import { LiveDocuments, TIMING, type Timing } from "./documents.ts";
import { isSame } from "./token.ts";

export type Settings = {
  port: number;
  secret: string;
  backendUrl: string;
  timing?: Timing;
  /** How often the backend is asked what waits, and how soon again when it didn't answer. */
  sweepMs?: number;
  awayMs?: number;
  /** How long the backend is waited for. */
  answerMs?: number;
  /** How many writes from outside each document remembers having made. */
  remembered?: number;
};

const SWEEP_MS = 30_000;
const AWAY_MS = 5_000;
/** How long `stop` goes on trying to store. Less than compose waits before it kills (`stop_grace_period`). */
const GRACE_MS = 20_000;

export type Service = { port: number; documents: LiveDocuments; stop: (graceMs?: number) => Promise<string[]> };

/** What the backend asks of a document: `POST /documents/{room}/{what}`. */
const ANSWERS: Record<string, (documents: LiveDocuments, room: string, body: any) => unknown> = {
  /** Not waited for: it is done sooner or later (`sweep`). */
  pull: (documents, room) => void documents.pull(room).catch(() => undefined),
  close: (documents, room, { user }: { user: string | null }) => documents.close(room, user),
};

const STATUS: Record<Refusal["reason"], number> = { "other-document": 409, "not-text": 404, "not-allowed": 403, away: 503, superseded: 503 };

const answer = async (documents: LiveDocuments, secret: string, request: IncomingMessage): Promise<[number, unknown]> => {
  if (request.url === "/health") {
    const said = documents.say();
    return [said.ok ? 200 : 503, said];
  }
  const [, top, room = "", what = ""] = (request.url ?? "").split("/");
  const act = ANSWERS[what];
  if (request.method !== "POST" || top !== "documents" || act === undefined) return [404, { detail: "no such thing" }];
  if (!isSame(request.headers.authorization ?? "", `Bearer ${secret}`)) return [401, { detail: "not the backend" }];
  try {
    return [200, (await act(documents, room, await json(request))) ?? {}];
  } catch (problem) {
    if (problem instanceof Refusal) return [STATUS[problem.reason], { detail: problem.reason }];
    console.error(`${what} ${room}:`, problem);
    return [500, { detail: "it went wrong" }];
  }
};

/**
 * An error nobody caught that is only somebody's connection ending: nothing of
 * this service is half done because of it, so it is no reason to end. Anything
 * else is, and the service is started again (`main.ts`).
 */
export const isOnlyAWire = (problem: unknown): boolean =>
  ["ECONNRESET", "EPIPE", "ECONNABORTED", "ETIMEDOUT", "ERR_STREAM_WRITE_AFTER_END", "ERR_STREAM_DESTROYED"].includes((problem as { code?: unknown } | null)?.code as string);

export const serve = async (settings: Settings): Promise<Service> => {
  const { port, secret, backendUrl, timing = TIMING, sweepMs = SWEEP_MS, awayMs = AWAY_MS, answerMs, remembered } = settings;
  const documents = new LiveDocuments(new Backend(backendUrl, secret, answerMs), secret, timing, remembered);
  const { hocuspocus } = documents;

  const http: Server = createServer((request, response) => {
    void answer(documents, secret, request)
      .catch((problem: unknown): [number, unknown] => {
        console.error(`${request.method} ${request.url}:`, problem);
        return [500, { detail: "it went wrong" }];
      })
      .then(([status, body]) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      });
  });
  type Joined = ReturnType<typeof hocuspocus.handleConnection>;
  const joined = new WeakMap<object, Joined>();
  const sockets = crossws({
    hooks: {
      open: (peer) => {
        const socket = peer.websocket as unknown as Parameters<typeof hocuspocus.handleConnection>[0] & {
          on: (event: "pong", heard: () => void) => void;
        };
        const connection = hocuspocus.handleConnection(socket, peer.request as Request);
        joined.set(peer, connection);
        // One who only reads says nothing for minutes, and is there all the same.
        socket.on("pong", () => connection.touch());
      },
      message: (peer, message) => joined.get(peer)?.handleMessage(message.uint8Array()),
      close: (peer, { code = 1000, reason = "" }) => joined.get(peer)?.handleClose({ code, reason }),
    },
  });
  http.on("upgrade", (request, socket, head) => {
    // Anybody reaches this, signed in or not. They may be gone before they are answered, and
    // a socket's error that nobody listens for ends the process.
    socket.on("error", () => undefined);
    // crossws makes an address of the Host, and throws on one that is none.
    if (!URL.canParse(`http://${request.headers.host ?? ""}${request.url ?? ""}`)) return void socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    void sockets.handleUpgrade(request, socket, head).catch((problem: unknown) => {
      console.error("joining:", problem);
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(port, resolve));

  // The sweep is also how this service knows the backend is there: sooner again while it isn't.
  let sweptAt = 0;
  const sweep = () => {
    if (Date.now() - sweptAt < sweepMs && !documents.isBackendAway) return;
    sweptAt = Date.now();
    void documents.sweep().catch(() => undefined);
  };
  const sweeping = setInterval(sweep, Math.min(sweepMs, awayMs));
  sweep();

  return {
    port: (http.address() as { port: number }).port,
    documents,
    stop: async (graceMs = GRACE_MS) => {
      clearInterval(sweeping);
      http.close();
      const lost = await documents.finish(graceMs);
      sockets.closeAll(1012, "restarting", true);
      http.closeAllConnections();
      return lost;
    },
  };
};
