type Notifier = {
  sendNotification: (method: string, params: unknown) => Promise<void>;
};

type NewWorkerRequest = {
  type: "browser/newWorker";
  initialData: unknown;
  port: MessagePort;
};

const isNewWorkerRequest = (data: unknown): data is NewWorkerRequest =>
  (data as NewWorkerRequest | undefined)?.type === "browser/newWorker";

/**
 * Type evaluation happens on child workers, which the server cannot spawn from
 * inside a worker: it asks the page for one and hands back the port to speak on.
 */
const relayChildWorkers = (server: Worker, newWorker: () => Worker) =>
  server.addEventListener("message", ({ data }: MessageEvent) => {
    if (!isNewWorkerRequest(data)) return;
    const { initialData, port } = data;
    newWorker().postMessage(
      { type: "browser/boot", mode: "background", initialData, port },
      [port],
    );
  });

/**
 * The server's requests for child workers travel over the same channel as its
 * JSON-RPC; a reader given the worker itself reports each one as an error.
 */
export const rpcOnly = (server: Worker) =>
  ({
    addEventListener: server.addEventListener.bind(server),
    set onmessage(listen: (event: MessageEvent) => void) {
      server.addEventListener("message", (event: MessageEvent) => {
        if (!isNewWorkerRequest(event.data)) listen(event);
      });
    },
  }) as unknown as Worker;

export const startPyright = (newWorker: () => Worker) => {
  const server = newWorker();
  relayChildWorkers(server, newWorker);
  server.postMessage({ type: "browser/boot", mode: "foreground" });
  return server;
};

/**
 * The language server keeps its own synchronous, in-memory filesystem inside
 * the worker. This only makes the path exist — content reaches the server as
 * an open document.
 */
export const createFile = (client: Notifier, uri: string) =>
  client.sendNotification("pyright/createFile", { uri });

export const deleteFile = (client: Notifier, uri: string) =>
  client.sendNotification("pyright/deleteFile", { uri });

/**
 * Makes every path in `files` exist with its text, in one notification: a
 * whole package, which nothing opens as a document. Needs the worker as
 * `pyright-patch.js` leaves it; unpatched, only `uri` would exist, empty.
 */
export const createPackage = (
  client: Notifier,
  uri: string,
  files: Record<string, string>,
) => client.sendNotification("pyright/createFile", { uri, files });
