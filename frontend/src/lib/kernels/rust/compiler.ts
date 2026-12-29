/**
 * Rust, compiled and run in the browser: the page's side of
 * `toolchain.worker.ts`. One worker for the page, made the first time Rust
 * is wanted, holds the toolchain (about 58 MB, downloaded once and then
 * cached by the browser) for every run after.
 */
import ToolchainWorker from "./toolchain.worker?worker";
import type { FromWorker, ToWorker } from "./toolchain.worker";

/** Whether a path is Rust. */
export const RUST = /\.rs$/i;

let worker: Worker | undefined;
let loaded = false;
const listeners = new Set<(message: FromWorker | "failed") => void>();

const send = (message: ToWorker) => toolchain().postMessage(message);

const toolchain = () => {
  if (worker) return worker;
  worker = new ToolchainWorker();
  worker.addEventListener("message", (event: MessageEvent<FromWorker>) => {
    const message = event.data;
    if (message.type === "ready") loaded = true;
    for (const listener of listeners) listener(message);
  });
  // Its code couldn't be fetched, say. The next run has another one made.
  worker.addEventListener("error", () => {
    if (loaded) return;
    worker?.terminate();
    worker = undefined;
    for (const listener of listeners) listener("failed");
  });
  return worker;
};

/** Start downloading the toolchain now rather than at the first Run. */
export const warm = () => {
  if (loaded) return;
  send({ type: "load" });
};

/** Whether the toolchain is loaded: a Run starts compiling at once. */
export const isLoaded = () => loaded;

/** A crate's name from its root file's: `guess-2.rs` is `guess_2`. */
export const crateNameOf = (path: string) => {
  const stem = (path.split("/").pop() ?? "main").replace(/\.rs$/i, "");
  const name = stem.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return /^[a-z_]/.test(name) ? name : `_${name}`;
};

export type Run = {
  /** The crate: every `.rs` file under the root's folder, named from that folder. */
  files: { name: string; content: string }[];
  /** The crate root, named as in `files`. */
  root: string;
  /** The root's folder in the workspace, which diagnostics name files from. */
  directory: string;
  /** Run the crate's tests, not its `main` (`tests.ts`'s `isTestCrate` says when). */
  tests?: boolean;
  on: {
    /** Diagnostics from the compiler, or what the program writes. */
    output: (stream: "compiler" | "stdout" | "stderr", text: string) => void;
    /** The program is waiting for a line: the answer, or `null` for end of input. */
    input: () => Promise<string | null>;
    /** The compile is fetching a crate ("rand 0.9.2"), the first time this browser uses it. */
    download?: (crate: string) => void;
  };
};

/** How a crate's tests went. */
export type TestCounts = { passed: number; failed: number; ignored: number };

let runs = 0;

/**
 * Compile the crate and run it. `exited` ends with how far it got: compiled
 * or not, and the program's exit code. Never rejects: what goes wrong outside
 * the program is an `error`.
 */
export const run = ({ files, root, directory, tests, on }: Run) => {
  const id = `${Date.now().toString(36)}-${++runs}`;
  let resolve: (value: {
    compiled: boolean;
    code: number;
    error?: string;
    tests?: TestCounts;
  }) => void = () => {};
  const exited = new Promise<{
    compiled: boolean;
    code: number;
    error?: string;
    tests?: TestCounts;
  }>((done) => (resolve = done));
  let compiled = false;
  const listener = async (message: FromWorker | "failed") => {
    if (message === "failed") return finish({ compiled, code: -1, error: "the Rust toolchain could not be loaded" });
    if ("id" in message && message.id !== id) return;
    switch (message.type) {
      case "output":
        on.output(message.stream, message.text);
        break;
      case "download":
        on.download?.(message.crate);
        break;
      case "input": {
        const line = await on.input();
        send({ type: "stdin", id, text: line });
        break;
      }
      case "done":
        if (message.stage === "compile") {
          compiled = message.code === 0;
          if (!message.runs) finish({ compiled, code: message.code });
        } else finish({ compiled: true, code: message.code, tests: message.tests });
        break;
      case "error":
        finish({ compiled, code: -1, error: message.text });
        break;
    }
  };
  const finish = (result: {
    compiled: boolean;
    code: number;
    error?: string;
    tests?: TestCounts;
  }) => {
    listeners.delete(listener);
    resolve(result);
  };
  listeners.add(listener);
  send({
    type: "run",
    id,
    files,
    root,
    crateName: crateNameOf(root),
    directory,
    tests,
  });
  return { exited, cancel: () => send({ type: "cancel", id }) };
};

import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace crateNameOf {
  /** rustc takes a crate name of letters, digits and underscores, not starting with a digit */
  export type Names = Table<
    typeof crateNameOf,
    [
      [args: [path: "week-1/main.rs"], expected: "main"],
      [args: [path: "guess-2.rs"], expected: "guess_2"],
      [args: [path: "2048.rs"], expected: "_2048"],
      [args: [path: "Hello.RS"], expected: "hello"],
    ]
  >;
}
