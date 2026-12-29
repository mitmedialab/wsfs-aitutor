/// <reference types="vite/client" />

/**
 * Runs C, C++, Go and Rust in the browser, with nothing but static files behind it.
 *
 * The same shape as the Python kernel as far as a terminal is concerned -- a
 * `run` that streams outputs and hands back an `interrupt` -- so the terminal
 * does not have to know which one it is talking to.
 *
 * A run is two steps: the page's compiler turns the file (and the headers and
 * sibling sources it can see) into a WebAssembly module, and a fresh worker
 * runs the module under WASI. Reading `cin` blocks that worker on a shared
 * buffer until the terminal has an answer.
 */
import RunWorker from "./run.worker?worker";
import type { RunRequest, RunResponse, WrittenFile } from "./run.worker";
import { STDIN } from "./protocol";
import { compile, warm as warmCompiler } from "./compiler";
import * as go from "../go/interpreter";
import * as rust from "../rust/compiler";
import { hasTestsBesideMain, isTestCrate } from "../rust/tests";
import { contents, type Contents } from "../python/contents";
import { make, type Output } from "../python/output";
import type {
  Awaitable,
  FileSystem,
} from "../python";

/**
 * What the terminal answers with to say "no more input", which is what a
 * person at a real terminal says with ctrl+D. A program reading until the end
 * of input (`while (cin >> x)`) has no other way to be told.
 */
export const END_OF_INPUT = "\u0004";

/** What a {@link CppKernel} reads the workspace through, and asks `cin` of. */
export type Environment = {
  /**
   * Paths are relative to the workspace root. Without `put`, files the
   * program writes are not kept. `get` answers nothing only where there is no such
   * file, and throws for one that it can't read.
   */
  fs: Pick<FileSystem.Read, "get" | "listDirectory"> &
    Partial<Pick<FileSystem.Write, "put">>;
  /** Asked when the program reads `cin`; `prompt` is what it printed since its last newline. */
  input: (prompt: string) => Awaitable<string>;
  /**
   * Stop was pressed. A `get` or `put` that still waits has to end now, and a `put`
   * that waited must not be made any more. Required, so that nobody whose files wait
   * for a server forgets it.
   */
  onStop: () => void;
};

type On = {
  start?: () => void;
  complete?: (outputs: Output.Specific[]) => void;
  output?: (output: Output.Specific) => void;
};

const C = /\.c$/i;
const SOURCE = /\.(cpp|cc|cxx|c\+\+|c)$/i;
const READABLE = /\.(cpp|cc|cxx|c\+\+|c|h|hpp|hh|hxx|inc|inl|tpp|txt)$/i;

/** Whether this kernel will take the file. */
export const runnable = (path: string) => SOURCE.test(path) || go.GO.test(path) || rust.RUST.test(path);

/**
 * Whether the file at `path` has tests that Run does not run, so they are
 * offered apart: a Rust file with a `main` and `#[test]`s too, as a Rustlings
 * exercise has. (A Rust file of tests and no `main` runs them on Run.)
 */
export const testable = (path: string, code: string) => rust.RUST.test(path) && hasTestsBesideMain(code);

/** Fetch what running `path` needs (the C++ compiler, Go's interpreter, or the Rust toolchain) now rather than at its first Run. */
export const warm = (path = "main.cpp") => {
  if (go.GO.test(path)) go.warm();
  else if (rust.RUST.test(path)) rust.warm();
  else warmCompiler();
};

/** How a program is started, beyond its bytes. */
type Invocation = { args: string[]; env?: string[]; directory?: string };

const directoryOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** What is too much to copy into a program's world on every run. */
const LIMITS = { files: 500, file: 8 << 20, total: 32 << 20 };

const bytesOf = (contents: string | Uint8Array) =>
  typeof contents === "string" ? new TextEncoder().encode(contents) : contents;

/**
 * Every file in the workspace, as bytes: what the program finds when it opens
 * a file by name, and what the compiler finds when it `#include`s one. Each as it was
 * read, which goes back with what the program writes over it (`CppKernel.keep`). And why it
 * is without each of the others, by path: it will take those for files that aren't
 * there, and may not put its own in their place (`CppKernel.keep`).
 */
const collect = async (fs: Environment["fs"], wasStopped: () => boolean) => {
  const files: Record<string, Uint8Array> = {};
  const read = new Map<string, Contents>();
  const leftOut = new Map<string, string>();
  let total = 0;
  const walk = async (directory: string) => {
    const names = (await fs.listDirectory(directory)) ?? [];
    for (const name of names) {
      if (wasStopped()) return;
      const path = directory ? `${directory}/${name}` : name;
      if (Object.keys(files).length >= LIMITS.files) {
        leftOut.set(path, "there are too many files to give it all");
        continue;
      }
      const entry = await Promise.resolve(fs.get(path)).catch((reason) => {
        leftOut.set(path, reason instanceof Error ? reason.message : String(reason));
      });
      if (entry === undefined || entry === null) continue;
      if (typeof entry === "object" && "directory" in entry) {
        await walk(path);
        continue;
      }
      const bytes = bytesOf(entry);
      if (bytes.byteLength > LIMITS.file || total + bytes.byteLength > LIMITS.total) {
        leftOut.set(path, "it is too large to give it");
        continue;
      }
      total += bytes.byteLength;
      files[path] = bytes;
      read.set(path, entry);
    }
  };
  await walk("");
  return { files, read, leftOut };
};

type World = Awaited<ReturnType<typeof collect>>;

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Text if it is text, because that is what the workspace stores a text file as. */

const MAIN = /\bmain\s*\(/;

/**
 * Compiles and runs one C or C++ file per `run`, in a fresh worker each time.
 * See this folder's README for what a program can and cannot do.
 *
 * @example
 * const kernel = new CppKernel({ fs, input, onStop });
 * const outputs = await kernel.run({ code, path: "main.cpp" }).result;
 */
export default class CppKernel {
  private worker: Worker | undefined;
  private disposed = false;

  constructor(private readonly environment: Environment) {}

  /** See {@link warm}. */
  static readonly warm = warm;
  /** See {@link runnable}. */
  static readonly runnable = runnable;
  /** See {@link testable}. */
  static readonly testable = testable;

  /**
   * Compile `code` as the file at `path` and run it.
   *
   * Every workspace file is copied in first, and sibling sources without a
   * `main` are linked in. Returns at once. `result` never rejects: a compile
   * error, a crash, a non-zero exit and a stop all end it with an `error`
   * output. Files the program wrote are put back into the workspace before
   * it settles, one after another, each once the server has answered for the one
   * before, however long that takes. `interrupt` ends that too: the one that waits is
   * given up, none after it is put, and the output says which.
   *
   * `tests` runs a Rust file's tests rather than its `main`, as `cargo test`
   * would (see {@link testable}); other languages have no such run.
   */
  run(request: { code: string; path: string; on?: On; tests?: boolean }) {
    const { code, path, on, tests = false } = request;
    const outputs: Output.Specific[] = [];
    const emit = (output: Output.Specific) => {
      outputs.push(output);
      on?.output?.(output);
    };
    const text = (name: "out" | "err", value: string) =>
      emit(make("stream", name, value));
    const emitError = (ename: string, evalue: string) =>
      emit(make("error", { ename, evalue, traceback: [] }));

    let stopped = false;
    /** Ends what goes on. Whether the run then still has something to say, and ends by itself. */
    let stop = (): boolean | void => {
      emitError("Stopped", "the program was stopped");
    };
    /** WHATEVER A RUN WAITS FOR, STOP ENDS IT: a compiler that never comes, too. */
    let giveUp = () => {};
    const givenUp = new Promise<void>((resolve) => (giveUp = resolve));

    const work = async () => {
      try {
        const world = await collect(this.environment.fs, () => stopped);
        const { files } = world;
        if (stopped || this.disposed) return;
        files[path] = bytesOf(code);
        // The text that it was given of itself, which the file may be past by now.
        world.read.set(path.replace(/^\/+/, ""), code);

        if (rust.RUST.test(path)) {
          await this.runRust(code, path, files, tests, emit, (s) => (stop = s), () => stopped);
          return;
        }

        if (go.GO.test(path)) {
          // The terminal names a file from the root (`/hello.go`); the
          // interpreter is given it relative to its current directory, which
          // is the workspace.
          const relative = path.replace(/^\/+/, "");
          delete files[path];
          files[relative] = bytesOf(code);
          if (!go.isLoaded()) text("out", "Loading Go (only needed once)…\n");
          const interpreter = await go.interpreter();
          if (stopped || this.disposed) return;
          await this.execute(interpreter, go.invocation(relative), world, emit, (s) => (stop = s), () => stopped);
          return;
        }

        const language = C.test(path) ? "c" : "c++";
        const sources = [path];
        // Siblings that implement what the entry declares come along, unless
        // they bring a `main` of their own.
        if (SOURCE.test(path))
          for (const [other, contents] of Object.entries(files))
            if (
              other !== path &&
              SOURCE.test(other) &&
              (C.test(other) ? language === "c" : language === "c++") &&
              directoryOf(other) === directoryOf(path) &&
              !MAIN.test(decode(contents))
            )
              sources.push(other);

        let hasAnnounced = false;
        const compilation = await compile(
          {
            // Only what a compiler could want: the rest is for the program.
            files: Object.fromEntries(
              Object.entries(files)
                .filter(([name]) => READABLE.test(name))
                .map(([name, bytes]) => [name, decode(bytes)]),
            ),
            sources,
            directory: directoryOf(path),
            language,
          },
          (fraction) => {
            if (stopped || hasAnnounced || fraction >= 1) return;
            hasAnnounced = true;
            text("out", "Downloading the C++ compiler (only needed once)…\n");
          },
        );
        if (stopped || this.disposed) return;
        if (compilation.log.trim()) text("err", compilation.log);
        if (!compilation.wasm) {
          emitError("CompileError", "the program did not compile");
          return;
        }
        const program = { args: [path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "a.out"] };
        await this.execute(compilation.wasm, program, world, emit, (s) => (stop = s), () => stopped);
      } catch (reason) {
        if (!stopped)
          emitError(
            "Error",
            reason instanceof Error ? reason.message : String(reason),
          );
      }
    };
    const result = (async () => {
      on?.start?.();
      await Promise.race([work(), givenUp]);
      on?.complete?.(outputs);
      return outputs;
    })();

    return {
      result,
      interrupt: () => {
        if (stopped) return;
        stopped = true;
        if (!stop()) giveUp();
        // Not every caller is type-checked (`e2e/browser/run-go.mjs`).
        this.environment.onStop?.();
      },
    };
  }

  private execute(
    wasm: Uint8Array | WebAssembly.Module,
    invocation: Invocation,
    world: World,
    emit: (output: Output.Specific) => void,
    onStop: (stop: () => boolean | void) => void,
    wasStopped: () => boolean,
  ) {
    return new Promise<void>((resolve) => {
      const control = new SharedArrayBuffer(8);
      const data = new SharedArrayBuffer(1 << 16);
      const state = new Int32Array(control);
      const bytes = new Uint8Array(data);
      const worker = (this.worker = new RunWorker());

      const finish = () => {
        worker.terminate();
        if (this.worker === worker) this.worker = undefined;
        resolve();
      };

      const answer = (length: number, text?: string) => {
        if (text !== undefined) {
          // `encodeInto` refuses shared memory, so it goes through a copy.
          const encodedText = new TextEncoder().encode(text).subarray(0, bytes.length);
          bytes.set(encodedText);
          length = encodedText.length;
        }
        Atomics.store(state, STDIN.length, length);
        Atomics.store(state, STDIN.state, STDIN.ANSWERED);
        Atomics.notify(state, STDIN.state);
      };

      const sayStopped = () => emit(make("error", { ename: "Stopped", evalue: "the program was stopped", traceback: [] }));
      /** The program has ended, and what it wrote is being put into the workspace. */
      let isKeeping = false;
      onStop(() => {
        if (isKeeping) return true; // `keep` hears of it, and says what became of each file first
        sayStopped();
        finish();
      });
      const end = async (writtenFiles: WrittenFile[], error?: { ename: string; evalue: string }) => {
        isKeeping = true;
        await this.keep(writtenFiles, world, emit, wasStopped);
        if (wasStopped()) sayStopped();
        else if (error) emit(make("error", { ...error, traceback: [] }));
        finish();
      };

      worker.addEventListener("message", async (event: MessageEvent<RunResponse>) => {
        const message = event.data;
        if (wasStopped()) return;
        switch (message.type) {
          case "lines":
            emit(make("stream", message.stream === "stdout" ? "out" : "err", message.text));
            break;
          case "question": {
            // A line longer than the buffer is delivered in pieces by the worker's reads.
            const line = await this.environment.input(message.prompt);
            if (wasStopped()) break;
            if (line === END_OF_INPUT) answer(-1);
            else answer(0, line + "\n");
            break;
          }
          case "exit":
            await end(
              message.writtenFiles,
              message.code === 0 ? undefined : { ename: "NonZeroExit", evalue: `the program exited with status ${message.code}` },
            );
            break;
          case "crash":
            await end(message.writtenFiles, { ename: "RuntimeError", evalue: message.message });
            break;
        }
      });

      worker.addEventListener("error", () => {
        if (wasStopped() || isKeeping) return;
        emit(make("error", { ename: "Error", evalue: "what runs the program could not be loaded", traceback: [] }));
        finish();
      });

      worker.postMessage(
        {
          wasm,
          ...invocation,
          control,
          data,
          files: world.files,
        } satisfies RunRequest,
      );
    });
  }

  /**
   * Compile the crate whose root is `path` and run it, in the page's one
   * Rust toolchain (`../rust/compiler.ts`). The crate is every `.rs` file
   * under the root's folder: rustc reads those its `mod`s name, from where
   * they are. The program cannot open the workspace's files (yet). Its
   * tests run instead of `main` when `asTests` asks, or when there is no
   * `main` to run (`isTestCrate`).
   */
  private async runRust(
    code: string,
    path: string,
    files: Record<string, Uint8Array>,
    asTests: boolean,
    emit: (output: Output.Specific) => void,
    onStop: (stop: () => boolean | void) => void,
    wasStopped: () => boolean,
  ) {
    const relative = path.replace(/^\/+/, "");
    const directory = directoryOf(relative);
    const prefix = directory ? `${directory}/` : "";
    const crate = Object.entries(files)
      .map(([name, bytes]) => [name.replace(/^\/+/, ""), bytes] as const)
      .filter(([name]) => rust.RUST.test(name) && name.startsWith(prefix) && name !== relative)
      .map(([name, bytes]) => ({ name: name.slice(prefix.length), content: decode(bytes) }));
    crate.push({ name: relative.slice(prefix.length), content: code });

    if (!rust.isLoaded()) emit(make("stream", "out", "Loading Rust (about 60 MB, only needed once)…\n"));
    /**
     * What the program printed since its last newline, held back as the C/C++
     * worker holds it: if the program then reads, it is the prompt the
     * question is asked with, which the terminal shows with the answer.
     */
    let line = "";
    const flush = () => {
      if (line) emit(make("stream", "out", line));
      line = "";
    };
    const root = relative.slice(prefix.length);
    const tests = asTests || isTestCrate(code, crate.filter(({ name }) => name !== root).map(({ content }) => content));
    const job = rust.run({
      files: crate,
      root,
      directory,
      tests,
      on: {
        output: (stream, text) => {
          if (wasStopped()) return;
          if (stream !== "stdout") return emit(make("stream", "err", text));
          const all = line + text;
          const end = all.lastIndexOf("\n");
          if (end >= 0) emit(make("stream", "out", all.slice(0, end + 1)));
          line = all.slice(end + 1);
        },
        download: (crate) => {
          if (!wasStopped()) emit(make("stream", "out", `Downloading crate ${crate}…\n`));
        },
        input: async () => {
          const prompt = line;
          line = "";
          const answer = await this.environment.input(prompt);
          return answer === END_OF_INPUT ? null : `${answer}\n`;
        },
      },
    });
    onStop(() => {
      job.cancel();
      flush();
      emit(make("error", { ename: "Stopped", evalue: "the program was stopped", traceback: [] }));
    });
    const { compiled, code: status, error, tests: counts } = await job.exited;
    if (wasStopped()) return;
    flush();
    if (error) emit(make("error", { ename: "Error", evalue: error, traceback: [] }));
    else if (!compiled) emit(make("error", { ename: "CompileError", evalue: "the program did not compile", traceback: [] }));
    else if (counts?.failed)
      emit(
        make("error", {
          ename: "TestsFailed",
          evalue: `${counts.failed} of ${counts.passed + counts.failed} tests failed`,
          traceback: [],
        }),
      );
    else if (status !== 0)
      emit(make("error", { ename: "NonZeroExit", evalue: `the program exited with status ${status}`, traceback: [] }));
  }

  /**
   * Files the program wrote go into the workspace, where its author can see them.
   * Nothing more once it was stopped: by the time the server is back, its person may
   * have typed in the next one.
   */
  private async keep(
    writtenFiles: WrittenFile[],
    { read, leftOut }: Pick<World, "read" | "leftOut">,
    emit: (output: Output.Specific) => void,
    wasStopped: () => boolean,
  ) {
    const { put } = this.environment.fs;
    if (!put) return;
    const say = (path: string, why: unknown) => emit(make("stream", "err", `Could not save ${path}: ${why instanceof Error ? why.message : why}\n`));
    for (const { path, bytes } of writtenFiles) {
      const whyLeftOut = leftOut.get(path);
      if (wasStopped()) say(path, "the program was stopped.");
      else if (whyLeftOut !== undefined) say(path, `there is a file of that name, which the program ran without (${whyLeftOut}).`);
      else
        try {
          await put(path, contents.fromBytes(bytes), read.get(path) ?? null);
        } catch (reason) {
          say(path, reason);
        }
    }
  }

  /** Stop any program running, and refuse to start one that is compiling. */
  dispose() {
    this.disposed = true;
    this.worker?.terminate();
    this.worker = undefined;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `CppKernel.harness.ts`.
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { runWithNoCompiler } from "./CppKernel.harness";

declare namespace CppKernel {
  /** Every run ends: with the reason, if there is no compiler to be had, and then the next run asks for one again. And Stop ends one that waits for it. */
  export type WithNoCompiler = Table<
    typeof runWithNoCompiler,
    [
      [args: ["can't be loaded"], expected: { ended: ["Error: the C++ compiler could not be loaded", "Error: the C++ compiler could not be loaded"]; made: 2 }],
      [args: ["never answers, and is stopped"], expected: { ended: ["Stopped: the program was stopped", "Stopped: the program was stopped"]; made: 1 }],
    ]
  >;
}
