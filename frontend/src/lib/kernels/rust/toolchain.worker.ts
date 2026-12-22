/**
 * The Rust toolchain, in a worker of its own for as long as the page is open:
 * rustc (with Cranelift) and the Wild linker, compiled to WebAssembly, and the
 * standard library for wasm32-wasip1-threads. A run compiles a crate and then
 * runs the program it makes, in the same kernel (`vendor/kernel.js`): an
 * in-memory filesystem and processes, each thread a worker of its own.
 *
 * Adapted from `kernel/kernel-worker.js` of rust-playground-inbrowser
 * (Apache-2.0; see README.md), keeping what a terminal needs: the prebuilt
 * crates (`crates.ts`), fetched when a program names one, but no formatting
 * or emit modes, and stdin that asks the terminal for a line only when the
 * program reads one.
 *
 * Messages from the page ({@link ToWorker}):
 *   load            start downloading the toolchain (a run does too)
 *   run             compile `files` (named as in the workspace) with `root`
 *                   as the crate root, then run the program; with `tests`,
 *                   build the test harness instead and run each test
 *                   (`tests.ts`)
 *   stdin           a line for run `id`'s program; `text: null` is end of input
 *   cancel          stop run `id`, compiling or running
 * Messages to the page ({@link FromWorker}):
 *   status          what is happening: loading, compiling, running
 *   ready           the toolchain is loaded
 *   output          text from the compiler (diagnostics) or the program
 *   download        run `id`'s compile is fetching `crate` ("rand 0.9.2")
 *                   from the network, the first time it is used
 *   input           run `id`'s program is waiting for a line
 *   done            a stage ended: `compile` (then `runs` says whether a
 *                   run follows) or `run`, with its exit code, and for
 *                   tests how many passed, failed and were ignored
 *   error           something went wrong outside the program
 */
import { Kernel, OutOfMemoryError, importedMemory } from "./vendor/kernel.js";
import { File } from "./vendor/fs.js";
import { Crates } from "./crates";
import { failureText, judge, listed, shouldPanic, split, summary, withoutShouldPanic } from "./tests";

export type ToWorker =
  | { type: "load" }
  | {
      type: "run";
      id: string;
      files: { name: string; content: string }[];
      root: string;
      crateName: string;
      directory: string;
      /** Build the test harness (`--test`) and run the tests, not `main`. */
      tests?: boolean;
    }
  | { type: "stdin"; id: string; text: string | null }
  | { type: "cancel"; id: string };

export type FromWorker =
  | { type: "status"; text: string }
  | { type: "ready" }
  | {
      type: "output";
      id: string;
      stream: "compiler" | "stdout" | "stderr";
      text: string;
    }
  | { type: "input"; id: string }
  | { type: "download"; id: string; crate: string }
  | {
      type: "done";
      id: string;
      stage: "compile" | "run";
      code: number;
      ms: number;
      runs?: boolean;
      tests?: { passed: number; failed: number; ignored: number };
    }
  | { type: "error"; id?: string; text: string };

const post = (message: FromWorker) => postMessage(message);

const SYSROOT = "/sysroot";
const TARGET = "wasm32-wasip1-threads";
const SELF_CONTAINED = `${SYSROOT}/lib/rustlib/${TARGET}/lib/self-contained`;
const CRATES = "/crates";

/** The toolchain, put here by `config/rust-kernel/vite.js` and served as hashed assets. */
const RUSTC = new URL("./toolchain/rustc.wasm.gz", import.meta.url);
const WILD = new URL("./toolchain/wild.wasm.gz", import.meta.url);
const SYSROOT_BUNDLE = new URL("./toolchain/sysroot.bundle", import.meta.url);

const createBrowserWorker = () => {
  const worker = new Worker(
    new URL("./vendor/thread-worker.js", import.meta.url),
    { type: "module" },
  );
  return {
    postMessage: (message: unknown) => worker.postMessage(message),
    // The kernel's own message type (`FromThread` in vendor/kernel.js), passed through.
    onMessage: (handle: (message: never) => void) => {
      worker.onmessage = (event) => handle(event.data as never);
    },
    terminate: () => worker.terminate(),
  };
};

const status = (text: string) => post({ type: "status", text });

const fetchOk = async (url: URL) => {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response;
};

/** The memory limits of the module in `response`, read from the start of its body. */
const limitsOf = async (response: Response) => {
  const reader = response.body!.getReader();
  let buffer = new Uint8Array(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      const next = new Uint8Array(buffer.length + value.length);
      next.set(buffer);
      next.set(value, buffer.length);
      buffer = next;
    }
    const limits = importedMemory(buffer);
    if (limits !== undefined || done) {
      void reader.cancel();
      return limits;
    }
  }
};

/**
 * `body` unzipped. It may arrive unzipped already: vite's dev server sends a
 * `.gz` file with `Content-Encoding: gzip`, so the browser unzips it, while
 * the built app's server sends the bytes as they are. Gzip's first two bytes
 * tell which.
 */
const unzipped = async (body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader();
  const first = await reader.read();
  const whole = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.value) controller.enqueue(first.value);
      if (first.done) controller.close();
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  const gzipped = first.value?.[0] === 0x1f && first.value?.[1] === 0x8b;
  return gzipped
    ? whole.pipeThrough(
        new DecompressionStream("gzip") as ReadableWritablePair<
          Uint8Array,
          Uint8Array
        >,
      )
    : whole;
};

/** A gzipped toolchain program, compiled while it downloads. */
const program = async (url: URL) => {
  const response = await fetchOk(url);
  const [forCompile, forLimits] = (await unzipped(response.body!)).tee();
  const wasm = new Response(forCompile, {
    headers: { "Content-Type": "application/wasm" },
  });
  const [module, limits] = await Promise.all([
    WebAssembly.compileStreaming(wasm),
    limitsOf(new Response(forLimits)),
  ]);
  return { module, limits };
};

/** A bundle (the playground's scripts/bundle.py) into the filesystem under `root`; files stay compressed until opened. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const addBundle = (fs: any, bundle: Uint8Array, root: string) => {
  const view = new DataView(bundle.buffer, bundle.byteOffset);
  if (new TextDecoder().decode(bundle.subarray(0, 4)) !== "PGB2")
    throw new Error(`${root}: not a bundle`);
  const length = view.getUint32(4, true);
  const files: [string, number, number, number][] = JSON.parse(
    new TextDecoder().decode(bundle.subarray(8, 8 + length)),
  );
  const base = 8 + length;
  for (const [path, offset, size, unpacked] of files) {
    const bytes = bundle.slice(base + offset, base + offset + size);
    const file =
      size === unpacked ? new File(bytes) : File.compressed(bytes, unpacked);
    const parts = path.split("/");
    const name = parts.pop()!;
    fs.mkdirp(`${root}/${parts.join("/")}`).entries.set(name, file);
  }
};

// Memory limits, in 64 KiB pages, as the playground sets them: browsers
// reserve shared memory's maximum up front, and Safari counts it against a
// tight budget, so lists are tried largest first.
const MIB = 16;
const agent = self.navigator?.userAgent ?? "";
const WEBKIT = /AppleWebKit/.test(agent) && !/Chrome\/|Chromium\//.test(agent);
const LOW_MEMORY =
  ((self.navigator as { deviceMemory?: number }).deviceMemory ?? 8) < 4;
const MOBILE = /Android|iPhone|iPod|Mobi/.test(agent);
const THRIFTY = WEBKIT || LOW_MEMORY || MOBILE;
const limits = (mobile: number[], thrifty: number[], roomy: number[]) =>
  (MOBILE ? mobile : THRIFTY ? thrifty : roomy).map((mib) => mib * MIB);
const RUSTC_MAX_PAGES = limits([384, 256], [768, 512, 384, 256], [1024, 512]);
const LINKER_MAX_PAGES = limits([128, 64], [256, 128, 64], [256]);
const PROGRAM_MAX_PAGES = limits(
  [256, 128, 64],
  [1024, 512, 256, 128, 64],
  [4096, 2048, 1024, 512],
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let kernel: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let rustc: any;
let loading: Promise<void> | undefined;
/** The crates programs may use, or null if this build has none. */
let crates: Crates | null = null;
/** The run whose compile is under way: only one is at a time (`takeCompiler`). */
let compiling: string | undefined;

const load = () =>
  (loading ??= (async () => {
    status("Loading the Rust toolchain…");
    const [compiler, wild, sysroot, available] = await Promise.all([
      program(RUSTC),
      program(WILD),
      fetchOk(SYSROOT_BUNDLE).then(
        async (response) => new Uint8Array(await response.arrayBuffer()),
      ),
      Crates.load((crate) => {
        if (compiling) post({ type: "download", id: compiling, crate });
      }),
    ]);
    crates = available;
    const linker = { ...wild, maxPages: LINKER_MAX_PAGES };
    rustc = { ...compiler, maxPages: RUSTC_MAX_PAGES };
    kernel = new Kernel({
      createWorker: createBrowserWorker,
      programs: { "wasm-ld": linker },
      pool: THRIFTY ? 0 : 4,
      retireTimeout: WEBKIT ? null : 1000,
    });
    if (!THRIFTY) {
      kernel.keepWarm(rustc);
      kernel.keepWarm(linker);
    }
    addBundle(kernel.fs, sysroot, SYSROOT);
    crates?.mount(kernel.fs, CRATES);
    kernel.fs.mkdirp("/tmp");
    kernel.fs.mkdirp("/work");
    status("Ready.");
    post({ type: "ready" });
  })());

const decoders = new Map<string, TextDecoder>();
const textOf = (id: string, stream: string, bytes: Uint8Array) => {
  const key = `${id}:${stream}`;
  if (!decoders.has(key)) decoders.set(key, new TextDecoder());
  return decoders.get(key)!.decode(bytes, { stream: true });
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const running = new Map<string, any>();
/**
 * Compilers, which Safari cannot kill: a process killed while it runs wasm
 * leaves a thread Safari can neither stop nor free. There a cancelled compile
 * finishes, its output dropped, as the playground does.
 */
const compilers = new WeakSet<object>();
const cancelled = new Set<string>();

/** One compiler at a time: a compile waits for the one before it. */
let compilerFree = Promise.resolve();
const takeCompiler = async () => {
  const before = compilerFree;
  let free = () => {};
  compilerFree = new Promise<void>((resolve) => (free = resolve));
  await before;
  return free;
};

/** A name stays inside the run's directory. */
const safe = (name: string) =>
  !name.split("/").some((part) => part === "" || part === "." || part === "..");

const run = async ({
  id,
  files,
  root,
  crateName,
  directory,
  tests,
}: Extract<ToWorker, { type: "run" }>) => {
  try {
    await load();
  } catch (reason) {
    loading = undefined;
    throw reason;
  }
  const fs = kernel.fs;
  const dir = `/work/${id}`;
  const outFile = `${dir}/out.wasm`;
  const out =
    (stream: "compiler" | "stdout" | "stderr") => (bytes: Uint8Array) => {
      if (!cancelled.has(id))
        post({ type: "output", id, stream, text: textOf(id, stream, bytes) });
    };
  let started = performance.now();
  let code: number;
  const freeCompiler = await takeCompiler();
  try {
    if (cancelled.delete(id)) {
      post({
        type: "done",
        id,
        stage: "compile",
        code: 137,
        ms: 0,
        runs: false,
      });
      return;
    }
    fs.mkdirp(dir);
    for (const { name, content } of files)
      if (safe(name)) fs.writeFile(`${dir}/${name}`, tests ? withoutShouldPanic(content) : content);
    status("Compiling…");
    started = performance.now();
    compiling = id;
    const compile = kernel.spawn(rustc, {
      args: [
        "rustc",
        `${dir}/${root}`,
        "--edition=2024",
        `--crate-name=${crateName}`,
        tests ? "--test" : "--crate-type=bin",
        `--target=${TARGET}`,
        `--sysroot=${SYSROOT}`,
        "-o",
        outFile,
        "-Copt-level=0",
        // A thread that outgrows its stack traps instead of writing over the heap.
        "-Cllvm-args=wasm-stack-limit",
        // Diagnostics and panics name files as the workspace does.
        `--remap-path-prefix=${dir}/=${directory ? `${directory}/` : ""}`,
        "-Clinker=wasm-ld",
        "-Clinker-flavor=wasm-ld",
        `-Clink-arg=${SELF_CONTAINED}/crt1-command.o`,
        "-L",
        SELF_CONTAINED,
        // All 4 GiB a 32-bit program can address: the kernel decides what is reserved.
        `-Clink-arg=--max-memory=${2 ** 32}`,
        // The crates the program names, and no others.
        ...(crates?.args(
          CRATES,
          files.map(({ content }) => content),
        ) ?? []),
        // The terminal shows plain text.
        "--color=never",
        "-Zthreads=1",
      ],
      env: { RUST_BACKTRACE: "0", HOME: "/tmp", TMPDIR: "/tmp" },
      stdout: out("compiler"),
      stderr: out("compiler"),
    });
    compilers.add(compile);
    running.set(id, compile);
    code = await compile.exited;
  } finally {
    compiling = undefined;
    freeCompiler();
  }
  if (cancelled.has(id)) code = 137;
  const built: Uint8Array | undefined = fs.readFile(outFile) ?? undefined;
  const runs = code === 0 && built !== undefined && !cancelled.has(id);
  post({
    type: "done",
    id,
    stage: "compile",
    code,
    ms: performance.now() - started,
    runs,
  });
  fs.remove(dir);
  if (!runs) {
    running.delete(id);
    cancelled.delete(id);
    status("Ready.");
    return;
  }

  status("Running…");
  started = performance.now();
  const bytes = built.slice();
  const module = await WebAssembly.compile(bytes);
  if (cancelled.delete(id)) {
    running.delete(id);
    post({ type: "done", id, stage: "run", code: 137, ms: 0 });
    status("Ready.");
    return;
  }
  if (tests) {
    await runTests(id, { bytes, module }, crateName, files);
    status("Ready.");
    return;
  }
  const process = kernel.spawn(
    { bytes, module, maxPages: PROGRAM_MAX_PAGES },
    {
      args: [crateName],
      env: {},
      stdin: "pipe",
      onStdinWait: () => post({ type: "input", id }),
      stdout: out("stdout"),
      stderr: out("stderr"),
    },
  );
  running.set(id, process);
  const exitCode = await process.exited;
  running.delete(id);
  cancelled.delete(id);
  post({
    type: "done",
    id,
    stage: "run",
    code: exitCode,
    ms: performance.now() - started,
  });
  status("Ready.");
};

const errorText = (error: unknown) => {
  if (error instanceof OutOfMemoryError) return error.message;
  if (!(error instanceof Error)) return String(error);
  return `${error.name}: ${error.message}`;
};

/**
 * The harness `program`, run once to list its tests and then once for each,
 * reported as cargo reports them (see `tests.ts` for why one process each).
 * What a passing test prints is not shown, as cargo does not show it.
 */
const runTests = async (
  id: string,
  program: { bytes: Uint8Array; module: WebAssembly.Module },
  crateName: string,
  files: { name: string; content: string }[],
) => {
  const started = performance.now();
  const say = (text: string) => {
    if (!cancelled.has(id)) post({ type: "output", id, stream: "stdout", text });
  };
  const capture = async (args: string[]) => {
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const text = { stdout: "", stderr: "" };
    const into = (stream: "stdout" | "stderr") => (bytes: Uint8Array) => {
      text[stream] += decoders[stream].decode(bytes, { stream: true });
    };
    const process = kernel.spawn(
      { ...program, maxPages: PROGRAM_MAX_PAGES },
      {
        args: [crateName, ...args],
        env: {},
        stdin: "pipe",
        onStdinWait: () => post({ type: "input", id }),
        stdout: into("stdout"),
        stderr: into("stderr"),
      },
    );
    running.set(id, process);
    const code: number = await process.exited;
    running.delete(id);
    return { code, ...text };
  };
  const finish = (code: number, counts?: { passed: number; failed: number; ignored: number }) => {
    cancelled.delete(id);
    post({ type: "done", id, stage: "run", code, ms: performance.now() - started, tests: counts });
  };

  const list = await capture(["--list", "--format=terse"]);
  if (cancelled.has(id)) return finish(137);
  if (list.code !== 0) {
    post({ type: "output", id, stream: "stderr", text: list.stderr });
    return finish(list.code);
  }
  const names = listed(list.stdout);
  const panics = shouldPanic(files.map(({ content }) => content));
  say(`running ${names.length} test${names.length === 1 ? "" : "s"}\n`);
  const counts = { passed: 0, failed: 0, ignored: 0 };
  const failures: { name: string; text: string }[] = [];
  for (const name of names) {
    const ran = await capture([
      "--exact",
      name,
      "--nocapture",
      "--test-threads=1",
      "-Zunstable-options",
      "--force-run-in-process",
      "--format=json",
    ]);
    if (cancelled.has(id)) return finish(137);
    const { event, output } = split(ran.stdout);
    const expected = panics[name.split("::").pop() ?? name];
    const outcome = judge(ran.code, event, ran.stderr, expected);
    if (outcome === "ok") counts.passed++;
    else if (outcome === "ignored") counts.ignored++;
    else {
      counts.failed++;
      failures.push({ name, text: failureText(output + ran.stderr, expected) });
    }
    say(`test ${name} ... ${outcome}\n`);
  }
  if (failures.length)
    say(
      "\nfailures:\n\n" +
        failures.map(({ name, text }) => `---- ${name} ----\n${text}\n\n`).join("") +
        "failures:\n" +
        failures.map(({ name }) => `    ${name}\n`).join(""),
    );
  say(`\n${summary(counts.passed, counts.failed, counts.ignored)}\n`);
  finish(counts.failed ? 101 : 0, counts);
};

onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case "load":
      load().catch((error) => {
        loading = undefined;
        post({
          type: "error",
          text: `Could not load the Rust toolchain: ${errorText(error)}`,
        });
      });
      break;
    case "run":
      run(message).catch((error) =>
        post({ type: "error", id: message.id, text: errorText(error) }),
      );
      break;
    case "stdin": {
      const process = running.get(message.id);
      if (!process) break;
      if (message.text === null) process.closeStdin();
      else process.writeStdin(new TextEncoder().encode(message.text));
      break;
    }
    case "cancel": {
      cancelled.add(message.id);
      const process = running.get(message.id);
      if (process && !(WEBKIT && compilers.has(process))) kernel.kill(process);
      break;
    }
  }
};
