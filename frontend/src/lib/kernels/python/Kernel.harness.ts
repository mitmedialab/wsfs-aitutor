/**
 * What the tests of `Kernel.ts` and `pyodide/instance.ts` call: a real Pyodide starting
 * over a host's files, in Node, and a kernel whose worker can't start, or takes for ever.
 * Imported as types only.
 */
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { vi } from "vitest";
import PythonKernel from "./Kernel";
import { PyodideInstance } from "./pyodide/instance";
import type { SyncFileSystem } from "./worker/emscripten-fs";
import type { Kernel } from "./worker/kernel-worker";

const PYODIDE = `${dirname(createRequire(import.meta.url).resolve("pyodide/package.json"))}/`;
const notFound = { ok: false, status: 404, error: new Error("Not found") } as const;

/** Start Python over a folder with one file, which can't be read. "started", or why it didn't. */
export const startOverAnUnreadableFile = async (name: string) => {
  const cantRead = { ok: false, status: 500, error: new Error(`${name} can't be read`) } as const;
  const isFolder = (path: string) => path === "" || path === "/" || path === "/home/pyodide";
  const syncFs = {
    get: ({ path }) => (path.endsWith(name) ? cantRead : notFound),
    look: ({ path }) => (isFolder(path) ? { ok: true, data: { directory: true } } : path.endsWith(name) ? { ok: true, data: { directory: false } } : notFound),
    stat: ({ path }) => (isFolder(path) ? { ok: true, data: { size: 0, directory: true } } : path.endsWith(name) ? cantRead : notFound),
    listDirectory: () => ({ ok: true, data: [name] }),
    put: () => notFound,
    delete: () => notFound,
    move: () => notFound,
  } satisfies SyncFileSystem;
  const python = new PyodideInstance({ globalThisId: "", interruptBuffer: new Uint8Array(1), indexURL: PYODIDE });
  const manager = { syncFs, output: () => undefined, flushOutput: () => undefined } as unknown as Kernel;
  return python.init(manager, "/home/pyodide").then(() => "started", (reason: Error) => reason.message.trim().split("\n").at(-1)!);
};

/** One kernel runs two pieces of code, and loads each before. What the second's write of `helper.py` was made from. */
export const runTwoPieces = async (as: "cells" | "programs") => {
  let says = "a = 1\n";
  let madeFrom: unknown = "nothing was put";
  // By the path in the folder that is mounted.
  const isFolder = (path: string) => path === "" || path === "/";
  const isIt = (path: string) => path === "/helper.py";
  const syncFs = {
    get: ({ path }) => (isIt(path) ? { ok: true, data: says } : notFound),
    look: ({ path }) => (isFolder(path) || isIt(path) ? { ok: true, data: { directory: !isIt(path) } } : notFound),
    stat: ({ path }) => (isFolder(path) || isIt(path) ? { ok: true, data: { size: isIt(path) ? says.length : 0, directory: !isIt(path) } } : notFound),
    listDirectory: () => ({ ok: true, data: ["helper.py"] }),
    put: (opts) => (isIt(opts.path) && (madeFrom = opts.madeFrom), { ok: true, data: undefined }),
    delete: () => notFound,
    move: () => notFound,
  } satisfies SyncFileSystem;
  const python = new PyodideInstance({ globalThisId: "", interruptBuffer: new Uint8Array(1), indexURL: PYODIDE });
  const manager = { syncFs, output: () => undefined, flushOutput: () => undefined } as unknown as Kernel;
  const run = async (code: string) => {
    await python.load(manager, code, "/home/pyodide/main.py");
    await python.run(code, "/home/pyodide/main.py", { goesOn: as === "cells" });
  };
  await python.init(manager, "/home/pyodide");
  await run('text = open("/home/pyodide/helper.py").read()');
  says += "CLASSMATE = 2\n";
  await run('with open("/home/pyodide/helper.py", "w") as f: f.write("b = 3\\n")');
  return madeFrom;
};

/** The worker of a kernel, on this thread: `kernel-worker.ts` as it is, or one that never says a word, or whose code can't be fetched. */
const stubWorker = (isMute: boolean, isMissing: boolean) => {
  class HereWorker extends EventTarget {
    #inside = new EventTarget();
    #loading = isMute
      ? new Promise<void>(() => undefined)
      : (vi.stubGlobal("self", Object.assign(this.#inside, { postMessage: (data: unknown) => this.dispatchEvent(new MessageEvent("message", { data })) })), import("./worker/kernel-worker").then(() => undefined));
    constructor() {
      super();
      if (isMissing) setTimeout(() => this.dispatchEvent(new Event("error")), 10);
    }
    postMessage(data: unknown) {
      void this.#loading.then(() => this.#inside.dispatchEvent(new MessageEvent("message", { data })));
    }
    terminate() {}
  }
  vi.stubGlobal("Worker", HereWorker);
};

/**
 * A program is run by a kernel that can't start, since Pyodide doesn't, or whose worker can't be loaded, or that takes for ever (`waits`), and is stopped then. How the run ended.
 */
export const runWhereNothingStarts = async (how: "can't start" | "can't be loaded" | "waits, and is stopped") => {
  stubWorker(how !== "can't start", how === "can't be loaded");
  vi.spyOn(PyodideInstance.prototype, "init").mockRejectedValue(new Error("no network"));
  const kernel = new PythonKernel(PythonKernel.Environment());
  const job = kernel.run({ code: "print(1)", path: "main.py" });
  await new Promise((wake) => setTimeout(wake, 500));
  if (how === "waits, and is stopped") job.interrupt();
  const outputs = await Promise.race([job.result, new Promise<undefined>((wake) => setTimeout(wake, 2_000))]);
  return outputs === undefined ? "still running" : outputs.map((one) => (one.output_type === "error" ? `${one.ename}: ${one.evalue}` : one.output_type));
};
