/** The one port of this service: browsers' websockets, and what the backend asks. */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { json } from "node:stream/consumers";

import crossws from "crossws/adapters/node";

import { Backend, Refusal, type Stored } from "./backend.ts";
import { LiveDocuments, TIMING, type Edit, type Timing } from "./documents.ts";
import { isSame } from "./token.ts";

export type Settings = { port: number; secret: string; backendUrl: string; timing?: Timing; sweepMs?: number };

const SWEEP_MS = 30_000;
/** How long `stop` goes on trying to store. Less than compose waits before it kills (`stop_grace_period`). */
const GRACE_MS = 20_000;

export type Service = { port: number; documents: LiveDocuments; stop: (graceMs?: number) => Promise<string[]> };

/** What the backend asks of a document: `POST /documents/{room}/{what}`. */
const ANSWERS: Record<string, (documents: LiveDocuments, room: string, body: any) => unknown> = {
  read: (documents, room, { document }: { document: Stored }) => documents.read(room, document),
  edit: (documents, room, { id, state, edits, user }: { id?: string; state: string; edits: Edit[]; user: string | null }) =>
    documents.edit(room, id, state, edits, user),
  /** Not waited for: it is done sooner or later (`sweep`). */
  pull: (documents, room) => void documents.pull(room).catch(() => undefined),
  close: (documents, room, { user }: { user: string | null }) => documents.close(room, user),
};

const STATUS: Record<Refusal["reason"], number> = { "other-document": 409, "not-text": 404, "not-allowed": 403, away: 503 };

const answer = async (documents: LiveDocuments, secret: string, request: IncomingMessage): Promise<[number, unknown]> => {
  if (request.url === "/health") return [200, { documents: documents.hocuspocus.getDocumentsCount(), connections: documents.hocuspocus.getConnectionsCount() }];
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

export const serve = async ({ port, secret, backendUrl, timing = TIMING, sweepMs = SWEEP_MS }: Settings): Promise<Service> => {
  const documents = new LiveDocuments(new Backend(backendUrl, secret), secret, timing);
  const { hocuspocus } = documents;

  const http: Server = createServer((request, response) => {
    void answer(documents, secret, request).then(([status, body]) => {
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
  http.on("upgrade", (request, socket, head) => void sockets.handleUpgrade(request, socket, head));
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(port, resolve));

  const sweep = () => void documents.sweep().catch(() => undefined);
  const sweeping = setInterval(sweep, sweepMs);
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
