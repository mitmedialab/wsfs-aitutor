/**
 * One compiled program, run to the end in a worker of its own.
 *
 * A worker per run is what makes Stop honest: a native loop cannot be asked to
 * stop, only ended, and ending a worker takes nothing else down with it.
 */
import { STDIN } from "./protocol";
import {
  WASI,
  Fd,
  File,
  Directory,
  PreopenDirectory,
  wasi as defs,
} from "@bjorn3/browser_wasi_shim";

export type RunRequest = {
  /** The program: bytes compiled here, or a module compiled once by the page (Go's interpreter). */
  wasm: Uint8Array | WebAssembly.Module;
  args: string[];
  /** `NAME=value`, what the program sees as its environment. */
  env?: string[];
  /** The name the workspace is mounted at: "." unless the program needs an absolute one. */
  directory?: string;
  /** Shared with the host: `[state, length]`, see `STDIN`. */
  control: SharedArrayBuffer;
  /** Where the host puts what was typed. */
  data: SharedArrayBuffer;
  /** The workspace, by path: what the program sees as its current directory. */
  files: Record<string, Uint8Array>;
};

/** A file the program created or changed. */
export type WrittenFile = { path: string; bytes: Uint8Array };

export type RunResponse =
  | { type: "lines"; stream: "stdout" | "stderr"; text: string }
  | { type: "question"; prompt: string }
  | { type: "exit"; code: number; writtenFiles: WrittenFile[] }
  | { type: "crash"; message: string; writtenFiles: WrittenFile[] };

const send = (message: RunResponse) => postMessage(message);

/**
 * Output goes out whole lines at a time, and no faster than the page can draw:
 * a loop that prints a million lines must not become a million messages.
 */
const BATCH_MS = 30;
class Lines {
  private partial = "";
  private pending = "";
  private last = 0;
  private decoder = new TextDecoder();
  constructor(private stream: "stdout" | "stderr") {}

  write(bytes: Uint8Array) {
    this.partial += this.decoder.decode(bytes, { stream: true });
    const cut = this.partial.lastIndexOf("\n");
    if (cut < 0) return;
    this.pending += this.partial.slice(0, cut + 1);
    this.partial = this.partial.slice(cut + 1);
    if (Date.now() - this.last >= BATCH_MS) this.flush();
  }

  flush() {
    if (this.pending) send({ type: "lines", stream: this.stream, text: this.pending });
    this.pending = "";
    this.last = Date.now();
  }

  /** The unfinished line, taken out: it is the prompt of the question about to be asked. */
  take() {
    const line = this.partial;
    this.partial = "";
    return line;
  }

  end() {
    this.pending += this.partial;
    this.partial = "";
    this.flush();
  }
}

class Stdout extends Fd {
  constructor(private lines: Lines) {
    super();
  }
  fd_fdstat_get() {
    const fdstat = new defs.Fdstat(defs.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(defs.RIGHTS_FD_WRITE);
    return { ret: 0, fdstat };
  }
  fd_write(data: Uint8Array) {
    this.lines.write(data);
    return { ret: 0, nwritten: data.byteLength };
  }
}

/** Blocks the worker until the page has an answer; `Atomics.wait` is why this is a worker. */
class Stdin extends Fd {
  private buffer = new Uint8Array(0);
  private eof = false;
  constructor(
    private control: Int32Array,
    private data: Uint8Array,
    private out: Lines,
    private err: Lines,
  ) {
    super();
  }
  fd_fdstat_get() {
    const fdstat = new defs.Fdstat(defs.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(defs.RIGHTS_FD_READ);
    return { ret: 0, fdstat };
  }
  fd_read(size: number) {
    if (this.buffer.length === 0 && !this.eof) this.fill();
    const data = this.buffer.slice(0, size);
    this.buffer = this.buffer.slice(size);
    return { ret: 0, data };
  }
  private fill() {
    // Whatever the program printed without a newline is what it is asking with.
    const prompt = this.out.take();
    this.out.flush();
    this.err.flush();
    Atomics.store(this.control, STDIN.state, STDIN.WAITING);
    send({ type: "question", prompt });
    Atomics.wait(this.control, STDIN.state, STDIN.WAITING);
    const length = Atomics.load(this.control, STDIN.length);
    if (length < 0) {
      this.eof = true;
      return;
    }
    this.buffer = this.data.slice(0, length);
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const mount = (files: Record<string, Uint8Array>) => {
  const root = new Directory(new Map());
  for (const [path, bytes] of Object.entries(files)) {
    const parts = path.split("/");
    const name = parts.pop()!;
    let at = root;
    for (const part of parts) {
      const existing = at.contents.get(part);
      if (existing instanceof Directory) at = existing;
      else {
        const directory = new Directory(new Map());
        at.contents.set(part, directory);
        at = directory;
      }
    }
    at.contents.set(name, new File(bytes));
  }
  return root;
};

/** What differs from what the program started with. */
const changes = (root: Directory, before: Record<string, Uint8Array>) => {
  const writes: WrittenFile[] = [];
  const walk = (directory: Directory, prefix: string) => {
    for (const [name, entry] of directory.contents) {
      const path = prefix + name;
      if (entry instanceof Directory) walk(entry, path + "/");
      else if (entry instanceof File) {
        const was = before[path];
        if (was === undefined || !sameBytes(was, entry.data))
          writes.push({ path, bytes: entry.data });
      }
    }
  };
  walk(root, "");
  return writes;
};

addEventListener("message", async (event: MessageEvent<RunRequest>) => {
  const { wasm, args, env = [], directory = ".", control, data, files } = event.data;
  const currentDirectory = new PreopenDirectory(directory, mount(files).contents);
  const out = new Lines("stdout");
  const err = new Lines("stderr");
  try {
    const wasi = new WASI(
      args,
      env,
      [
        new Stdin(new Int32Array(control), new Uint8Array(data), out, err),
        new Stdout(out),
        new Stdout(err),
        // What a relative path in the program is looked up in.
        currentDirectory,
      ],
    );
    const module =
      wasm instanceof WebAssembly.Module
        ? wasm
        : await WebAssembly.compile(wasm as Uint8Array<ArrayBuffer>);
    const instance = await WebAssembly.instantiate(module, {
      wasi_snapshot_preview1: wasi.wasiImport,
    });
    let code = 0;
    try {
      code = wasi.start(instance as never);
    } finally {
      out.end();
      err.end();
    }
    send({ type: "exit", code, writtenFiles: changes(currentDirectory.dir as Directory, files) });
  } catch (reason) {
    out.end();
    err.end();
    send({
      type: "crash",
      message: reason instanceof Error ? reason.message : String(reason),
      writtenFiles: changes(currentDirectory.dir as Directory, files),
    });
  }
});
