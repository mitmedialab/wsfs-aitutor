import type { AsyncMemory } from "./async-memory";
import {
  catchFailures,
  fileSystemMethods,
  sayFailures,
  type SyncFileSystem,
} from "./emscripten-fs";
import { WorkerBridge, type BridgeMessages } from "./bridge";
import type { Patience } from "./channel";
import { ObjectId, type ObjectProxyClient } from "./object-proxy";
import { PyodideInstance } from "../pyodide/instance";
import type { TaggedUnion } from "../utils";
import { make, type Output } from "../output";
import { Outflow } from "./outflow";

export namespace Kernel {
  type Source = {
    code: string;
    /**
     * The filename to associate with this code execution
     *
     * Relative paths will be resolved against the kernel's workspace root.
     *
     * @example /home/pyodide/main.py
     */
    file: string;
  };
  export type Requests = {
    initialize: {
      buffers: AsyncMemory.Buffers;
      globalThisId: string;
      /** Where Pyodide's runtime files are served from. */
      indexURL?: string;
      /** How long the worker waits on the host before giving up. */
      patience?: Patience;
      /**
       * The workspace root path for this kernel
       * (assumed to be where all executed files are located)
       * @example /home/pyodide
       */
      root: string;
    };
    run: Source & {
      unloadLocalModules?: boolean;
      /**
       * Whether the page replaces a display in place when it is updated (it
       * passed `on.update`). If not, figure updates arrive as new images and
       * an animation is sent as a few snapshots rather than every frame.
       */
      liveUpdates?: boolean;
      /** No file of its own: it is more of what ran last, as the next cell of a notebook is. */
      goesOn?: boolean;
    };
    load: Source;
    /** The page has drawn what was sent; see `Outflow`. */
    acknowledgment: {};
  };

  export type Responses = {
    /** `failure`: why Python can't start here, if it can't. */
    initializeEnd: { failure?: string };
    kernel_initialization: {
      kernelId: string;
    };
    loadEnd: {};
    /** One or more at once; see `Outflow`. */
    outputs: { outputs: Output.Specific[] };
    runEnd: {};
  } & BridgeMessages;

  export type Request<T extends keyof Requests = keyof Requests> =
    TaggedUnion<Requests> & { type: T };
  export type Response<T extends keyof Responses = keyof Responses> =
    TaggedUnion<Responses> & { type: T };

  export type RequestHandler = {
    [k in keyof Requests as `on${Capitalize<k>}`]: (
      manager: Kernel,
      data: Requests[k],
    ) => any;
  };
}

const handler = {
  onInitialize: async (manager, data) => {
    const bridge = new WorkerBridge(
      data.buffers,
      (message) => manager.postMessage(message),
      data.patience,
    );

    manager.proxy = bridge.objects;
    manager.outflow = new Outflow(
      (outputs) => manager.postMessage({ type: "outputs", outputs }),
      () => bridge.memory.shownCount,
    );
    manager.input = (prompt) => bridge.calls.call("input", "prompt", prompt);
    manager.syncFs = sayFailures(
      catchFailures(bridge.calls.facade<SyncFileSystem>("fs", [...fileSystemMethods])),
      (reason) => manager.output(make("stream", "err", `${reason}\n`)),
    );
    manager.pyodide = new PyodideInstance({
      globalThisId: data.globalThisId,
      interruptBuffer: bridge.memory.interrupter,
      indexURL: data.indexURL,
    });

    // The page waits for this, whatever becomes of it.
    const failure = await manager.pyodide.init(manager, data.root).then(
      () => undefined,
      (reason: unknown) => (reason instanceof Error ? reason.message : String(reason)),
    );
    manager.postMessage({ type: "initializeEnd", failure });
  },
  onRun: async (
    manager,
    { code, file, unloadLocalModules, liveUpdates, goesOn },
  ) => {
    let hasLoaded = false;
    manager.outflow.begin();
    try {
      await manager.pyodide.load(manager, code, file);
      if (unloadLocalModules) await manager.pyodide.unloadLocalModules();
      hasLoaded = true;
      manager.postMessage({ type: "loadEnd" });
      const value = await manager.pyodide.run(code, file, { liveUpdates, goesOn });
      if (value) manager.output(value);
    } catch (e) {
      manager.output(
        make("error", {
          ename: "ExecutionError",
          evalue: (e as Error).message,
          traceback: (e as Error).stack ? (e as Error).stack!.split("\n") : [],
        }),
      );
    } finally {
      manager.outflow.end();
      if (!hasLoaded) manager.postMessage({ type: "loadEnd" });
      manager.postMessage({ type: "runEnd" });
    }
  },
  onAcknowledgment: (manager) => manager.outflow.release(),
  onLoad: async (manager, { code, file }) => {
    try {
      await manager.pyodide.load(manager, code, file);
    } catch (e) {
      manager.output(
        make("error", {
          ename: "LoadError",
          evalue: (e as Error).message,
          traceback: (e as Error).stack ? (e as Error).stack!.split("\n") : [],
        }),
      );
    } finally {
      manager.postMessage({ type: "loadEnd" });
    }
  },
} satisfies Kernel.RequestHandler;

const handle = (manager: Kernel, msg: Kernel.Request) => {
  const { type } = msg;
  const methodName =
    `on${type.charAt(0).toUpperCase()}${type.slice(1)}` as keyof Kernel.RequestHandler;
  if (!(methodName in handler))
    throw new Error(`No handler for message type ${type}`);
  handler[methodName](manager, msg as any);
};

/**
 * Manages all the kernels in this worker.
 */
export class Kernel {
  /** BEGIN: Properties set by the initialize message */
  proxy!: ObjectProxyClient;
  input!: (prompt: string) => string;
  syncFs!: SyncFileSystem;
  pyodide!: PyodideInstance;
  outflow!: Outflow;
  /** END: Properties set by the initialize message */

  constructor() {
    const _handle = handle.bind(null, this);
    self.addEventListener("message", async (e: MessageEvent) => {
      if (!e.data) console.warn("Unexpected kernel worker  message:", e);
      else _handle(e.data);
    });
  }

  output(output: Output.Specific) {
    this.outflow.push(output);
  }

  /** Send what is waiting now, ahead of something the page should see it before. */
  flushOutput() {
    this.outflow.flush();
  }

  postMessage(message: Kernel.Response) {
    self.postMessage(message);
  }

  [ObjectId] = "";
}

const singleton = new Kernel();
export default singleton;
