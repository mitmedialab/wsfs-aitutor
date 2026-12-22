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
   * program writes are not kept.
   */
  fs: Pick<FileSystem.Read, "get" | "listDirectory"> &
    Partial<Pick<FileSystem.Write, "put">>;
  /** Asked when the program reads `cin`; `prompt` is what it printed since its last newline. */
  input: (prompt: string) => Awaitable<string>;
};

type On = {
  start?: () => void;
  complete?: (outputs: Output.Specific[]) => void;
  output?: (output: Output.Specific) => void;
};

const CPP = /\.(cpp|cc|cxx|c\+\+|hpp|hh|hxx)$/i;
const C = /\.c$/i;
const SOURCE = /\.(cpp|cc|cxx|c\+\+|c)$/i;
const READABLE = /\.(cpp|cc|cxx|c\+\+|c|h|hpp|hh|hxx|inc|inl|tpp|txt)$/i;
const MAX_FILES = 200;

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
 * a file by name, and what the compiler finds when it `#include`s one.
 */
const collect = async (fs: Environment["fs"]) => {
  const files: Record<string, Uint8Array> = {};
  let total = 0;
  const walk = async (directory: string) => {
    const names = (await fs.listDirectory(directory)) ?? [];
    for (const name of names) {
      if (Object.keys(files).length >= LIMITS.files) return;
      const path = directory ? `${directory}/${name}` : name;
      const entry = await fs.get(path);
      if (entry === undefined || entry === null) continue;
      if (typeof entry === "object" && "directory" in entry) {
        await walk(path);
        continue;
      }
      const bytes = bytesOf(entry);
      if (bytes.byteLength > LIMITS.file || total + bytes.byteLength > LIMITS.total)
        continue;
      total += bytes.byteLength;
      files[path] = bytes;
    }
  };
  await walk("");
  return files;
};

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Text if it is text, because that is what the workspace stores a text file as. */
const decodeIfText = (bytes: Uint8Array) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bytes;
  }
};

const MAIN = /\bmain\s*\(/;

/**
 * Compiles and runs one C or C++ file per `run`, in a fresh worker each time.
 * See this folder's README for what a program can and cannot do.
 *
 * @example
 * const kernel = new CppKernel({ fs, input });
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
   * it settles.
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
    let stop = () => {};

    const result = (async () => {
      on?.start?.();
      try {
        const files = await collect(this.environment.fs);
        files[path] = bytesOf(code);

        if (rust.RUST.test(path)) {
          await this.runRust(code, path, files, tests, emit, (s) => (stop = s), () => stopped);
          return outputs;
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
          if (stopped || this.disposed) return outputs;
          await this.execute(interpreter, go.invocation(relative), files, emit, (s) => (stop = s), () => stopped);
          return outputs;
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
            if (hasAnnounced || fraction >= 1) return;
            hasAnnounced = true;
            text("out", "Downloading the C++ compiler (only needed once)…\n");
          },
        );
        if (stopped || this.disposed) return outputs;
        if (compilation.log.trim()) text("err", compilation.log);
        if (!compilation.wasm) {
          emitError("CompileError", "the program did not compile");
          return outputs;
        }
        const program = { args: [path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "a.out"] };
        await this.execute(compilation.wasm, program, files, emit, (s) => (stop = s), () => stopped);
      } catch (reason) {
        emitError(
          "Error",
          reason instanceof Error ? reason.message : String(reason),
        );
      } finally {
        on?.complete?.(outputs);
      }
      return outputs;
    })();

    return {
      result,
      interrupt: () => {
        if (stopped) return;
        stopped = true;
        stop();
      },
    };
  }

  private execute(
    wasm: Uint8Array | WebAssembly.Module,
    invocation: Invocation,
    files: Record<string, Uint8Array>,
    emit: (output: Output.Specific) => void,
    onStop: (stop: () => void) => void,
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

      onStop(() => {
        emit(
          make("error", {
            ename: "Stopped",
            evalue: "the program was stopped",
            traceback: [],
          }),
        );
        finish();
      });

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
            await this.keep(message.writtenFiles, emit);
            if (message.code !== 0)
              emit(
                make("error", {
                  ename: "NonZeroExit",
                  evalue: `the program exited with status ${message.code}`,
                  traceback: [],
                }),
              );
            finish();
            break;
          case "crash":
            await this.keep(message.writtenFiles, emit);
            emit(make("error", { ename: "RuntimeError", evalue: message.message, traceback: [] }));
            finish();
            break;
        }
      });

      worker.postMessage(
        {
          wasm,
          ...invocation,
          control,
          data,
          files,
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
    onStop: (stop: () => void) => void,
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

  /** Files the program wrote go into the workspace, where its author can see them. */
  private async keep(
    writtenFiles: WrittenFile[],
    emit: (output: Output.Specific) => void,
  ) {
    const { put } = this.environment.fs;
    if (!put) return;
    for (const { path, bytes } of writtenFiles) {
      try {
        await put(path, decodeIfText(bytes));
      } catch (reason) {
        emit(
          make("stream", "err", `Could not save ${path}: ${reason instanceof Error ? reason.message : reason}\n`),
        );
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
