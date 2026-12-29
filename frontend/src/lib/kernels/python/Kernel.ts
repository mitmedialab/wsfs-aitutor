/// <reference types="vite/client" />

import KernelWorker from "./worker/kernel-worker?worker";
import { HostBridge } from "./worker/bridge";
import type { Patience } from "./worker/channel";
import type { Kernel } from "./worker/kernel-worker";
import { contents, type Contents } from "./contents";
import { base64, flatPromise, type Awaitable, type Expand } from "./utils";
import { Output, make } from "./output";
import fs, { type HostFileSystem } from "./fs";

/** What a {@link PythonKernel} is given to reach the page: files, and a way to ask. */
export type Environment = {
  /**
   * Filesystem the Python worker reads and writes through, including its mount
   * root. Every method may answer with a promise.
   */
  fs: HostFileSystem & {
    /**
     * The root path that the filesystem is mounted at in the Python environment.
     */
    root: string;
  };
  /** Prompt handler used when Python requests user input. */
  input: (prompt: string) => Awaitable<string>;
  /**
   * Where Pyodide's own runtime files are served from. Defaults to the CDN copy
   * matching the pinned Pyodide version; point it at a same-origin directory to
   * run without reaching the network.
   */
  indexURL?: string;
  /**
   * How long Python waits on the page before giving up on it.
   *
   * The default allows five minutes, which is generous for a filesystem and
   * short for a prompt a person has to answer. Raise it if the page can
   * legitimately take longer; there is no way to tell a slow answer from one
   * that is never coming, so this is the only thing that distinguishes them.
   */
  patience?: Patience;
  /**
   * A run begins. What this kernel asked of the page until now, it asked for itself:
   * it looks through the files as it is made, which may be long before.
   */
  onStart: () => void;
  /**
   * The run is being stopped, or was and is over now. A call of its that the page
   * hasn't answered yet is of no use to anybody: a write that waits for the server
   * must not be made any more. Required, so that nobody who has files forgets it.
   */
  onStop: () => void;
};

export namespace Run {
  type Callback<T extends any[] = []> = (...args: T) => any;

  /** What a run reports, in order: `start`, then `output`s (and `update`s), then `complete`. */
  export type Events = {
    /** The run is about to execute: its turn has come and the kernel is ready. */
    start: [];
    /**
     * Every output of the run, once it is over -- also after an error, an
     * interrupt, or a run canceled before it started (then empty).
     */
    complete: [outputs: Output.Specific[]];
    /** One output, as it arrives. */
    output: [output: Output.Specific];
    /**
     * A display was redrawn: `output` replaces `outputs[index]`, which has the
     * same `Output.displayId`. This is how a matplotlib figure that changes
     * -- an animation, `plt.pause` in a loop, `plt.show()` after more plotting
     * -- stays ONE image that changes rather than a new image per frame.
     *
     * Optional. Without it, an update arrives through `output` as one more
     * image, and the kernel sends an animation's frames far less often (a
     * few snapshots plus the last frame) so as not to flood the page.
     */
    update: [output: Output.DisplayData, index: number];
  };

  export type On = Partial<{
    [K in keyof Events]: Callback<Events[K]>;
  }>;

  /** A run that has been asked for. */
  export type Job = Expand<{
    /**
     * Stop it. Before it starts, it never does; once running, Python is
     * interrupted and, if it has not stopped within
     * `PythonKernel.STOP_GRACE_MS`, the kernel is killed.
     */
    interrupt: () => void;
    /** Every output, once the run is over. Never rejects: a failure is an `error` output. */
    result: Promise<Output.Specific[]>;
  }>;
}

/** Resolve a path relative to the configured filesystem root. */
const fromRoot = ({ fs: { root } }: Environment, path: string) =>
  root.endsWith("/")
    ? root + path.replace(/^\/+/, "")
    : root + "/" + path.replace(/^\/+/, "");

/** Default filename used when code is executed without an explicit path. */
const defaultPath = (env: Environment) => fromRoot(env, "temp.py");

/**
 * If `output` redraws a display already among `outputs`, where that display
 * is; otherwise -1. The flag saying so is removed either way: an update for a
 * display this run never showed is simply a new output.
 */
const updateIndex = (
  outputs: readonly Output.Specific[],
  output: Output.Specific,
): number => {
  if (!Output.is(output, "display_data") || !output.metadata?.update) return -1;
  const { update: _, ...metadata } = output.metadata;
  output.metadata = metadata;
  const id = Output.displayId(output);
  return id === undefined
    ? -1
    : outputs.findIndex((one) => Output.displayId(one) === id);
};

const nextFrame =
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame
    : (draw: () => void) => setTimeout(draw, 0);

/** Attach worker message handling for bridge traffic and kernel lifecycle events. */
const handleMessages = ({ worker, bridge, callbacks }: PythonKernel) => {
  /**
   * Batches of output received and not yet acknowledged. They are acknowledged
   * from the next animation frame, by which time they have been drawn, and the
   * worker paces itself on that; see `Outflow`.
   */
  let unshown = 0;
  const acknowledgeShown = () => {
    bridge.memory.markShown(unshown);
    unshown = 0;
    worker.postMessage({ type: "acknowledgment" } satisfies Kernel.Request<"acknowledgment">);
  };

  worker.addEventListener("message", (ev: MessageEvent) => {
    if (!ev.data) {
      console.warn("Unexpected message from kernel manager", ev);
      return;
    }
    const data = ev.data as Kernel.Response;

    if (bridge.handle(data)) return;
    if (data.type === "outputs") {
      for (const one of data.outputs) callbacks.output?.(one);
      if (unshown++ === 0) nextFrame(acknowledgeShown);
    } else if (data.type === "runEnd" || data.type === "loadEnd")
      callbacks[data.type]?.();
  });
};

/**
 * Python, running in a Pyodide worker, reading and writing the page's files
 * through `environment.fs` and asking the page for `input()`.
 *
 * Work is SERIALIZED: `load` and `run` calls each wait for the one before to
 * finish, in the order they were made. A kernel that has been `kill`ed
 * answers every later run with an error.
 *
 * @example
 * const kernel = new PythonKernel(PythonKernel.Environment({ fs, input }));
 * const outputs = await kernel.run({ code, path: "main.py" }).result;
 */
export default class PythonKernel {
  /** The worker Pyodide runs in. */
  readonly worker = new KernelWorker();
  /** The synchronous channel Python's filesystem and `input()` calls block on. */
  readonly bridge: HostBridge;
  readonly environment: Environment;

  readonly callbacks = {
    loadEnd: undefined as (() => void) | undefined,
    output: undefined as ((output: Output.Specific) => void) | undefined,
    runEnd: undefined as (() => void) | undefined,
  };

  /**
   * Settles once Pyodide has loaded in the worker, and rejects if it can't be. `run` and
   * `load` wait for it themselves.
   */
  readonly ready: Promise<void>;

  /** Whether it is known that nothing will ever run here: Python couldn't start, or was shut down. */
  get isBroken() {
    return this.dead || this.cantStart;
  }
  private cantStart = false;

  /**
   * How long a run gets to answer an interrupt before its worker is shut down.
   *
   * The interrupt is checked between bytecodes, so most programs stop within
   * milliseconds. A program suspended inside Pyodide's event loop -- which is
   * where `time.sleep` waits in browsers with promise integration -- has the
   * interrupt raised and swallowed in there and keeps going, as does anything
   * blocked inside a C call. Shutting the worker down is the only stop that
   * works for every program.
   */
  static readonly STOP_GRACE_MS = 1000;

  /** Whether the worker has been shut down; see `kill`. */
  private dead = false;

  private operationChain = Promise.resolve();

  /**
   * Reserve a turn in the serialized operation queue and return both the
   * previous operation and the completion handle for this operation.
   */
  private queueOperation() {
    const completion = flatPromise<void>();
    const previous = this.operationChain.catch((_) => 0);
    this.operationChain = completion.promise;
    return { previous, completion };
  }

  /** Wait for a one-shot worker lifecycle signal. */
  private signal(signal: "loadEnd" | "runEnd") {
    return new Promise<void>((resolve) => (this.callbacks[signal] = resolve));
  }

  /** Post a typed kernel request to the worker. */
  private post<T extends keyof Kernel.Requests>(request: Kernel.Request<T>) {
    this.worker.postMessage(request);
  }

  /** Create a kernel instance and initialize worker wiring. */
  constructor(environment: Environment) {
    this.environment = environment;
    const { fs, input } = environment;

    this.bridge = new HostBridge({ fs, input: { prompt: input } });
    handleMessages(this);
    const { worker, bridge } = this;

    const payload: Kernel.Request = {
      type: "initialize",
      root: fs.root,
      buffers: bridge.buffers,
      globalThisId: bridge.objects.registerRootObject(globalThis),
      indexURL: environment.indexURL,
      patience: environment.patience,
    };

    this.ready = new Promise((resolve, reject) => {
      const fail = (why: string) => {
        this.cantStart = true;
        reject(Object.assign(new Error(`Python could not start: ${why}`), { name: "KernelError" }));
      };
      // Its code couldn't be fetched, say. Once Python runs, this changes nothing.
      worker.addEventListener("error", (event) => {
        if (!hasStarted) fail(event.message || "its code could not be loaded");
      });
      let hasStarted = false;
      const onInitializeEnd = (ev: MessageEvent) => {
        if (!ev.data) return;
        const data = ev.data as Kernel.Response;
        if (data.type === "initializeEnd") {
          worker.removeEventListener("message", onInitializeEnd);
          if (data.failure !== undefined) return fail(data.failure);
          hasStarted = true;
          resolve();
        }
      };
      worker.addEventListener("message", onInitializeEnd);
      this.post(payload);
    });
    // Whoever runs something is told. Nobody else has to.
    this.ready.catch(() => undefined);
  }

  /** Interrupt the currently executing Python code, if any. */
  interrupt() {
    this.bridge.memory.interrupt();
    this.environment.onStop();
  }

  /** Clear the interrupt flag before a new operation starts. */
  clearInterrupt() {
    this.bridge.memory.clearInterrupt();
  }

  /**
   * Shut the worker down. The run in progress ends with an error saying so,
   * and this kernel cannot run anything again.
   */
  kill() {
    if (this.dead) return;
    this.dead = true;
    this.environment.onStop();
    this.worker.terminate();
    this.bridge.dispose();
    this.callbacks.output?.(
      make("error", {
        ename: "Stopped",
        evalue: "the program did not stop when asked, so it was shut down",
        traceback: [],
      }),
    );
    this.callbacks.loadEnd?.();
    this.callbacks.runEnd?.();
  }

  /**
   * Optimistically preload Python package dependencies for the provided code.
   *
   * This only resolves imports; it does not execute the code body.
   */
  load(code: string, filename?: string): Promise<void> {
    const { previous, completion } = this.queueOperation();
    return new Promise<void>(async (resolve) => {
      try {
        await this.ready;
        await previous;
        if (this.dead) return;
        const loadEnd = this.signal("loadEnd");
        const file = filename ?? defaultPath(this.environment);
        this.post({ type: "load", code, file });
        await loadEnd;
      } catch {
        // It can't start, which the run is told.
      } finally {
        completion.resolve();
        resolve();
      }
    });
  }

  /**
   * Execute Python code, optionally with lifecycle and output callbacks.
   *
   * Runs after every `load` and `run` asked for before it. Returns at once;
   * the outputs arrive through `on` and `result`.
   */
  run(code: string, on?: Run.On): Run.Job;
  /**
   * Execute Python code with optional path override and module unload behavior.
   */
  run(request: {
    code: string;
    /** Where the code runs as, relative to the filesystem root. Default `temp.py`. */
    path?: string;
    on?: Run.On;
    /**
     * Whether to unload local modules before executing the code.
     *
     * This can allow using the kernel to execute local files in a 'fresh' state without having to restart the kernel and/or reload external modules.
     *
     * In this way, the kernel can be used more like a traditional Python execution environment, where executing a file will re-import it and reflect changes to it and its dependencies
     * (while still maintaining the performance benefits of using an already initialized Pyodide instance and preserving already loaded external modules).
     */
    unloadLocalModules?: boolean;
  }): Run.Job;
  /** Run request implementation shared by both overload signatures. */
  run(
    arg:
      | string
      | {
          code: string;
          path?: string;
          on?: Run.On;
          unloadLocalModules?: boolean;
        },
    on?: Run.On,
  ): Run.Job {
    const code = typeof arg === "string" ? arg : arg.code;
    on ??= typeof arg !== "string" ? arg.on : undefined;

    const path =
      typeof arg === "string"
        ? defaultPath(this.environment)
        : (fromRoot(this.environment, arg.path ?? "temp.py") ??
          defaultPath(this.environment));

    const { previous, completion } = this.queueOperation();

    let isExecuting = false;
    let isInterrupted = false;
    let shouldExecute = true;
    const canceled = flatPromise<void>();

    /**
     * Once the worker has been asked to run, the interrupt buffer is asked to
     * stop it, and the worker is shut down if that has not worked within the
     * grace period. The queue stays held until the run reports back, so the
     * next run cannot overlap this one.
     *
     * ASKED ONCE. Asking again while the first is being handled can land the
     * second inside Pyodide's own completion path and leave the run hanging,
     * which is what the shutdown is for.
     */
    const interrupt = () => {
      if (!isExecuting) {
        shouldExecute = false;
        canceled.resolve();
        return;
      }
      isInterrupted = true;
      this.interrupt();
      setTimeout(() => {
        if (isExecuting) this.kill();
      }, PythonKernel.STOP_GRACE_MS);
    };

    const result = new Promise<Output.Specific[]>(async (resolve) => {
      const outputs = new Array<Output.Specific>();
      const push = (one: Output.Specific) => {
        outputs.push(one);
        on?.output?.(one);
      };
      try {
        // Python may take long to start, or for ever.
        await Promise.race([Promise.all([this.ready, previous]), canceled.promise]);

        if (!shouldExecute) return resolve(outputs);

        this.callbacks.output = (output) => {
          const index = updateIndex(outputs, output);
          if (index >= 0 && on?.update) {
            outputs[index] = output as Output.DisplayData;
            on.update(output as Output.DisplayData, index);
            return;
          }
          push(output);
        };

        if (this.dead) throw new Error("This kernel has been shut down");

        this.clearInterrupt();
        this.environment.onStart();
        on?.start?.();

        const loadEnd = this.signal("loadEnd");
        const runEnd = this.signal("runEnd");

        isExecuting = true;
        this.post({
          type: "run",
          code,
          file: path,
          unloadLocalModules:
            typeof arg === "string" ? false : arg.unloadLocalModules,
          liveUpdates: Boolean(on?.update),
        } satisfies Kernel.Request<"run">);

        await loadEnd;
        await runEnd;
      } catch (e: any) {
        push(
          make("error", {
            ename: e.name,
            evalue: e.message,
            traceback: e.stack ? e.stack.split("\n") : [],
          }),
        );
      } finally {
        isExecuting = false;
        // It may have written something more on its way out, and not waited for that.
        if (isInterrupted) this.environment.onStop();
        // One that was canceled ends before those ahead of it do.
        void previous.then(() => completion.resolve());
        on?.complete?.(outputs);
        resolve(outputs);
      }
    });

    return { interrupt, result };
  }

  /**
   * Terminate worker resources and shared memory handles. Unlike `kill`, a
   * run in progress is not told; its `result` never settles.
   */
  dispose() {
    this.environment.onStop();
    this.worker.terminate();
    this.bridge.dispose();
  }

  /** Build a `data:` URL for contents already in hand. */
  assetURL(request: { value: Contents; path: string }): string | null;
  assetURL(request: { value: Contents; mimeType: string }): string | null;
  /** Read the file out of the environment's filesystem, then build its URL. */
  assetURL(request: { path: string }): Promise<string | null>;
  assetURL(
    request:
      | { path: string }
      | ({ value: Contents } & ({ path: string } | { mimeType: string })),
  ) {
    if ("value" in request) return PythonKernel.AssetUrl(request);
    return this.readAssetURL(request.path);
  }

  private async readAssetURL(path: string) {
    const result = await this.environment.fs.get({ path });
    if (!result.ok || result.data === null) {
      console.warn(`Asset at path "${path}" not found or is a directory`);
      return null;
    }
    return PythonKernel.AssetUrl({ value: result.data, path });
  }

  /** Where the filesystem is mounted when nobody says: `/home/pyodide`. */
  static readonly DefaultFileSystemRoot = fs.defaultRoot;

  /** Default prompt implementation used by the kernel environment. */
  static readonly DefaultInput = (prompt: string) =>
    window.prompt(prompt) ?? "";

  /**
   * In-memory filesystem adapter that returns not-found for reads and no-ops
   * for writes.
   */
  static readonly EmptyFileSystem = fs.empty;

  /**
   * Create a read-only filesystem facade layered on top of an optional base
   * filesystem implementation.
   */
  static readonly ReadOnlyFileSystem = fs.readOnly;

  /**
   * Create a write-only filesystem facade layered on top of an optional base
   * filesystem implementation.
   */
  static readonly WriteOnlyFileSystem = fs.writeOnly;

  /** Create a read-write filesystem facade by composing read-only and write-only adapters. */
  static readonly ReadWriteFileSystem = fs.readWrite;

  /**
   * A `data:` URL for `value`, typed by `mimeType` or guessed from `path`'s
   * extension. Text that is already a `data:` URL is returned as it is; null
   * for no value.
   */
  static AssetUrl({
    value,
    ...rest
  }: {
    value: Contents;
  } & ({ path: string } | { mimeType: string })) {
    if (value === null || value === undefined) return null;
    if (contents.isText(value) && value.startsWith("data:")) return value;
    const mimeType =
      "mimeType" in rest ? rest.mimeType : fs.inferMimeType(rest.path);
    return `data:${mimeType};base64,${base64.encode(value)}`;
  }

  /** Build an environment with default filesystem and input handlers. */
  static readonly Environment = ({
    fs = PythonKernel.EmptyFileSystem(),
    input = PythonKernel.DefaultInput,
    onStart = () => undefined,
    onStop = () => undefined,
    ...rest
  }: Partial<Environment> = {}): Environment => ({ input, fs, onStart, onStop, ...rest });

  /** Construct a kernel with the default environment configuration. */
  static readonly Default = () => new PythonKernel(PythonKernel.Environment());
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `Kernel.harness.ts`.
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { runWhereNothingStarts } from "./Kernel.harness";

declare namespace PythonKernel {
  /** A run ends though its kernel never starts: with the reason, and at once if it is stopped before. */
  export type NothingStarts = Table<
    typeof runWhereNothingStarts,
    [
      [args: ["can't start"], expected: ["KernelError: Python could not start: no network"]],
      [args: ["can't be loaded"], expected: ["KernelError: Python could not start: its code could not be loaded"]],
      [args: ["waits, and is stopped"], expected: []],
    ]
  >;
}
