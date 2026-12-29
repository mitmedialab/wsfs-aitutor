import type { Kernel } from "../worker/kernel-worker";
import { InterruptedError } from "../worker/channel";
import { EMFS } from "../worker/emscripten-fs";
import {
  needsMatplotlib,
  patchMatplotlib,
  beginMatplotlibRun,
  endMatplotlibRun,
  closeFiles,
  unloadLocalModules,
  tryResolveProblematicDependencies,
  loadMsgFilterAndCollectPackages,
  tryLoadImportsOfLocallyImportedModules,
  addToSysPath,
} from "./modules";
import { loadPyodide, type PyodideAPI } from "pyodide";
import { defaultIndexURL } from "./index-url";
import { make, type Output } from "../output";
import { dirname } from "../utils";

const Char = {
  NewLine: 10,
} as const;

/**
 * Serves some properties from a local object instead of the proxied one. Purely
 * local: nothing here crosses to the other thread.
 */
const wrapExcluder = <T extends object>(
  proxiedObject: T,
  local: T,
  exclude: Set<string | symbol>,
): T =>
  new Proxy<T>(proxiedObject, {
    get(target, prop, receiver) {
      if (exclude.has(prop)) target = local;

      const value = Reflect.get(target, prop, receiver);

      if (typeof value !== "function") return value;
      return new Proxy(value, {
        apply(_, thisArg, args) {
          const calledWithProxy = thisArg === receiver;
          return Reflect.apply(value, calledWithProxy ? target : thisArg, args);
        },
      });
    },
    has(target, prop) {
      if (exclude.has(prop)) target = local;
      return Reflect.has(target, prop);
    },
  });

const decoder = new TextDecoder("utf-8");

/**
 * Python writes stdout one byte at a time, so a line is only text once every
 * byte of it has arrived: decoding byte by byte would split characters.
 */
const createPendingLine = () => {
  const bytes: number[] = [];
  return {
    push: (byte: number) => bytes.push(byte),
    take: () => {
      const text = decoder.decode(Uint8Array.from(bytes));
      bytes.length = 0;
      return text;
    },
    peek: () => decoder.decode(Uint8Array.from(bytes)),
  };
};

const io = (
  manager: Kernel,
): {
  [k in "stdin" | "stdout" | "stderr"]: Parameters<
    PyodideAPI[`set${Capitalize<k>}`]
  >[0];
} & {
  /** Sends whatever stdout is still pending, as the last line of a run. */
  flush: () => void;
} => {
  const line = createPendingLine();

  /**
   * One line, whenever Python asks to read.
   *
   * A WHOLE STRING RATHER THAN A CHARACTER AT A TIME, which is what fixes the
   * bug this used to have. `setStdin` accepts either, but the two are driven
   * very differently: a character function is called over and over to fill
   * whatever size of read Python asked for, and `null` is the only way to stop
   * it -- while a string function hands over a line and Pyodide ends the read
   * itself (`autoEOF`, on by default), then calls again for the next one.
   *
   * WHAT WENT WRONG BEFORE. The character version tried to be its own
   * `autoEOF`: deliver the bytes, then answer `null` once to close the read.
   * But that `null` was read as the END OF STDIN, not the end of a line --
   * measured, Python never asked again -- so the SECOND question a program
   * asked died:
   *
   *     x = input("hi")     # fine
   *     y = input("hello")  # EOFError: EOF when reading a line
   *
   * AND SIMPLY NOT SENDING `null` IS WORSE, which is worth writing down
   * because it is the obvious repair: Python's read wants a bufferful, so
   * without something to end it the character function is called until that
   * buffer is full -- a hundred-odd prompts for one `input()`. There is no
   * arrangement of that design that is right. This one hands Pyodide a line
   * and lets it do the ending, which is what the API is for.
   *
   * THE PROMPT IS TAKEN, NOT PEEKED AT, and that is a second bug gone. Python
   * writes `input`'s prompt to stdout without a newline, so it sits in the
   * pending line -- and reading it without clearing it left it there to be
   * glued onto whatever came next. The prompt of one question ended up in
   * front of the next question AND in front of the program's next line of
   * output: `hihello`, then `hihellox = alice`.
   *
   * IT GOES TO THE ASKER RATHER THAN TO THE OUTPUT, and that is a decision
   * rather than an omission. A terminal shows the prompt and what was typed
   * on ONE line -- `What is your name? Ada` -- and output here is a stack of
   * blocks, one per chunk, so anything written now would be stranded on a
   * line above the answer that has not been given yet. Whoever asks the
   * question is the one who knows when it was answered and can put the two
   * together; see `Runner.svelte`, which does exactly that. A handler that
   * wants the prompt in the transcript echoes it back with the answer.
   */
  const stdin = () => {
    let text: string;
    // What was printed before the question is on screen while it waits.
    manager.flushOutput();
    try {
      text = manager.input(line.take());
    } catch (reason) {
      /**
       * STOPPED WHILE WAITING FOR AN ANSWER, which is a real thing to do:
       * the question is drawn in the page now rather than in a modal, so Stop
       * is reachable while a program sits at `input()`.
       *
       * The worker is parked in a blocking call to the host when that
       * happens, and the channel raises so the interrupt can be noticed --
       * see `awaitAnswer`. But this function is called from inside
       * Emscripten's `read`, which has no idea what to do with an exception:
       * it logs `Error thrown in read` and turns it into EAGAIN, which is
       * neither true nor useful. End of input is something it does
       * understand, so that is what it is told, and Python raises the
       * `KeyboardInterrupt` it was already going to raise.
       *
       * ONLY THIS ONE. Anything else going wrong in here is a fault worth
       * seeing rather than a run being wound up.
       */
      if (reason instanceof InterruptedError) return null;
      throw reason;
    }
    return text.endsWith("\n") ? text : text + "\n";
  };

  const raw = (charCode: number) => {
    if (charCode === Char.NewLine)
      manager.output(make("stream", "out", line.take()));
    else line.push(charCode);
  };

  const batched = (output: string) =>
    manager.output(make("stream", "err", output));

  const flush = () => {
    const rest = line.take();
    if (rest) manager.output(make("stream", "out", rest));
  };

  return { stdin: { stdin }, stdout: { raw }, stderr: { batched }, flush };
};

export { defaultIndexURL };

export class PyodideInstance {
  readonly globalThisId: string;
  readonly interruptBuffer: Uint8Array<ArrayBufferLike>;
  readonly indexURL: string;

  proxiedGlobalThis: undefined | any;

  pyodide?: PyodideAPI;
  root?: string;
  private flushStdout?: () => void;
  private files?: EMFS;
  private plots = false;

  constructor(options: {
    globalThisId: string;
    interruptBuffer: Uint8Array<ArrayBufferLike>;
    indexURL?: string;
  }) {
    this.globalThisId = options.globalThisId;
    this.interruptBuffer = options.interruptBuffer;
    this.indexURL = options.indexURL ?? defaultIndexURL;
  }

  async init(manager: Kernel, root: string): Promise<any> {
    this.root = root;
    this.proxiedGlobalThis = this.proxyGlobalThis(manager, this.globalThisId);

    this.pyodide = await loadPyodide({
      indexURL: this.indexURL,
      fullStdLib: false,
    });

    const { stdin, stdout, stderr, flush } = io(manager);
    this.flushStdout = flush;

    this.pyodide.setStdin(stdin);
    this.pyodide.setStdout(stdout);
    this.pyodide.setStderr(stderr);

    this.pyodide.setInterruptBuffer(this.interruptBuffer);

    try {
      this.pyodide.FS.mkdirTree(root);
    } catch (e) {
      console.error("Error creating mount directory in FS", e, root);
    }

    this.files = new EMFS(this.pyodide, manager.syncFs);
    this.pyodide.FS.mount(this.files, {}, root);
    this.pyodide.registerJsModule("js", this.proxiedGlobalThis);

    // Names a program has always found already there; see `patch_matplotlib.py`,
    // which adds the rest of them.
    this.pyodide.runPython("import base64, io");
    await this.whileUninterruptible(() => this.makeReadyToPlot(manager, ""));
  }

  /**
   * Matplotlib, once something in the workspace could want it: as the kernel
   * starts, so that a run finds it ready, and again before each run, for what
   * has been written since. See `needs_matplotlib.py`.
   *
   * Plotting is an extra: a kernel whose page cannot fetch matplotlib still has
   * to finish starting, or every later call would wait on it forever.
   */
  private async makeReadyToPlot(manager: Kernel, code: string) {
    if (this.plots) return;
    try {
      if (!needsMatplotlib(this.pyodide!, code, this.root!)) return;
      this.plots = true;
      await patchMatplotlib(this.pyodide!, (payload) =>
        manager.output(make("display_data", "image", payload)),
      );
    } catch (error) {
      console.warn("Matplotlib is unavailable in this kernel", error);
    }
  }

  async unloadLocalModules() {
    console.log(
      "Unloaded modules:",
      await unloadLocalModules(this.pyodide!, this.root!),
    );
  }

  async addAncestryToSysPath(path: string, recursive = true) {
    let dir = dirname(path);
    while (dir !== this.root) {
      await addToSysPath(this.pyodide!, dir);
      if (!recursive) return;
      dir = dirname(dir);
    }
    await addToSysPath(this.pyodide!, this.root!);
  }

  /**
   * Interrupts are checked between bytecodes, which would cut package loading
   * off half way, so they are off while it happens — and back on afterwards,
   * or the run that follows could never be interrupted either. What the kernel reads
   * meanwhile, to see what a program imports, that program has not read.
   */
  private async whileUninterruptible<T>(work: () => Promise<T>) {
    this.pyodide!.setInterruptBuffer(undefined as any);
    this.files?.setKernelReading(true);
    try {
      return await work();
    } finally {
      this.files?.setKernelReading(false);
      this.pyodide!.setInterruptBuffer(this.interruptBuffer);
    }
  }

  async load(manager: Kernel, code: string, filename: string): Promise<void> {
    if (!this.pyodide)
      return console.warn("Worker has not yet been initialized");

    await this.whileUninterruptible(async () => {
      await this.makeReadyToPlot(manager, code);
      const { loadedPackages, messageCallback } =
        loadMsgFilterAndCollectPackages();
      await this.pyodide!.loadPackagesFromImports(code, { messageCallback });
      await tryResolveProblematicDependencies(this.pyodide!, loadedPackages);
      const { discoveredDirs } = await tryLoadImportsOfLocallyImportedModules(
        this.pyodide!,
        code,
        filename,
      );
      for (const dir of discoveredDirs)
        await this.addAncestryToSysPath(dir, false);
      await this.addAncestryToSysPath(filename, false);
    });
  }

  /** `goesOn`: it is more of the program that ran last, as the next cell of a notebook is, and knows what that had read. */
  async run(
    code: string,
    filename: string,
    { liveUpdates = false, goesOn = false } = {},
  ): Promise<Output.Specific | undefined | void> {
    if (!this.pyodide)
      return console.warn("Worker has not yet been initialized");

    await this.addAncestryToSysPath(filename);

    /**
     * `__file__`, which nothing else sets.
     *
     * THE `filename` BELOW DOES NOT DO IT, however much it looks as though it
     * should. Pyodide uses it to name the CODE OBJECT -- which is why a
     * traceback correctly says `File "/home/pyodide/ex1.3.py"` -- and that is
     * the whole of its effect. The name `__file__` is left undefined, so a
     * program that mentions it dies with a `NameError` while the traceback
     * above the error is busy printing the very path it was asking for.
     *
     * WHICH IS BECAUSE THIS IS AN `exec`, NOT AN IMPORT. `__file__` is set by
     * the import machinery when it loads a module; code handed over as a
     * string has been through none of that. A module the student imports gets
     * its own `__file__` in the ordinary way -- it is only the file they
     * pressed Run on that had none.
     *
     * SET PER RUN, and deliberately not cleaned up after. The kernel is pooled
     * and its globals outlive a single run, so the value has to be written
     * before every one of them rather than once -- and once that is true,
     * removing it afterwards would buy nothing except a window where the last
     * run's file is neither present nor correct.
     */
    this.pyodide.globals.set("__file__", filename);

    /**
     * FIGURES BELONG TO A RUN. The kernel is pooled, so a figure the last
     * program left open -- or `plt.ion()` left on -- would otherwise be drawn
     * into, or shown, by this one. See `patch_matplotlib.py`.
     */
    try {
      beginMatplotlibRun(this.pyodide, liveUpdates);
    } catch (error) {
      console.warn("could not reset matplotlib before the run", error);
    }

    if (!goesOn) this.files?.beginProgram();
    let result = await this.pyodide
      .runPythonAsync(code, { filename })
      .catch((error) => error);

    const stopped =
      result instanceof this.pyodide.ffi.PythonError &&
      result.type === "KeyboardInterrupt";

    // Not after Stop, which has a second to be done: what such a file holds is not saved.
    const leftOpen = this.files?.openToWrite() ?? [];
    if (leftOpen.length > 0 && !stopped) {
      try {
        closeFiles(this.pyodide, leftOpen);
      } catch (error) {
        console.warn("could not close the files a program left open", error);
      }
    }

    /**
     * WHAT THE RUN LEFT ON ITS LAST LINE. A program whose final print has no
     * newline -- `print("abc", end=" ")` -- ends with that text in two places
     * neither of which would ever send it: Python's `sys.stdout`, a
     * line-buffered `TextIOWrapper` that has not yet handed the bytes over,
     * and then the pending line above, which waits for a newline that is not
     * coming. Worse, the kernel is pooled: left there, the text was glued onto
     * the front of the NEXT run's first line. Both are drained here, Python's
     * first, and before the error below so output stays ahead of its
     * traceback, as it would in a terminal.
     */
    try {
      // `__import__` rather than `import`: this runs in the pooled main
      // namespace, and a bare import would leave `sys` bound there for the
      // student's next program to use without importing it.
      this.pyodide.runPython('__import__("sys").stdout.flush()');
    } catch (error) {
      console.warn("could not flush Python's stdout", error);
    }
    this.flushStdout?.();

    /**
     * THE LAST FRAME, AND THEN THE FIGURES ARE CLOSED. An animation draws at
     * most `LIVE_FPS` frames a second, so the one it ended on may have been
     * skipped; it is drawn now, even when the run raised -- the state a
     * program died in is the one worth seeing. After the output that came
     * before it and ahead of the traceback, as on a desktop.
     *
     * NOT AFTER STOP. A stopped run has `STOP_GRACE_MS` to report back before
     * its worker is shut down, and a render can take most of that; the
     * figures are closed without being drawn.
     */
    try {
      endMatplotlibRun(this.pyodide, !stopped);
    } catch (error) {
      console.warn("could not finish matplotlib after the run", error);
    }

    if (result instanceof this.pyodide.ffi.PythonError) {
      const { message, type } = result;
      const ename = type;
      const evalue = message.split(`${type}: `)[1]?.trim() ?? "";
      const lines = message.split("\n");
      const firstFileLine = lines.findIndex((line) => line.includes(filename))!;
      const traceback = lines.slice(firstFileLine);
      traceback.splice(0, 0, lines[0]); // Add the error type/message at the start
      return make("error", { ename, evalue, traceback });
    }

    /**
     * THE LAST EXPRESSION'S VALUE IS DISCARDED. A SCRIPT, NOT A PROMPT.
     *
     * `runPythonAsync` hands back the value of the final expression -- pyodide's
     * `last_expr` return mode, the same rule a REPL and a notebook cell follow --
     * and this used to render it as an `execute_result`. So a file ending in
     * `x + 3` printed `42` that the student never asked for, while the identical
     * `x + 3` one line higher printed nothing, because only the LAST one is
     * returned. That inconsistency is the whole complaint: it does not read as a
     * feature, it reads as the program doing something extra and inexplicable.
     *
     * What is pressed here is Run, on a file. Running a file is what `python
     * ex1.3.py` does, and that prints exactly what the program asked to print.
     * Notebook semantics belong to a notebook, and live in the sibling
     * `python-notebook-suede`, which is unaffected by this.
     *
     * NOTHING INTENDED IS LOST BY THIS, which is worth being precise about
     * because it is the obvious worry:
     *
     *   - `print(...)` writes to stdout and arrives as a `stream` output. It
     *     never traveled this path.
     *   - matplotlib figures are pushed out by `patch_matplotlib.py` calling
     *     `__python_web_kernel_emit_matplotlib` when `plt.show()` runs -- an
     *     explicit emit, not a returned value.
     *   - errors are returned above, before this, and still are.
     *
     * What IS gone is auto-display of a bare final expression: `x + 3`, a
     * DataFrame, a PIL image on the last line. Under script semantics none of
     * those print, and `print()` around them still does.
     *
     * The proxy is destroyed rather than dropped: it is a handle into the Python
     * heap, and letting it fall out of scope leaks the object it points at.
     */
    if (result instanceof this.pyodide.ffi.PyProxy) this.destroyToJsResult(result);
    return;
  }

  private proxyGlobalThis(manager: Kernel, id?: string) {
    // Special cases for the globalThis object. We don't need to proxy everything
    const noProxy = new Set<string | symbol>([
      "location",
      // Proxy navigator, however, some navigator properties do not have to be proxied
      // "navigator",
      "self",
      "importScripts",
      "addEventListener",
      "removeEventListener",
      "caches",
      "crypto",
      "indexedDB",
      "isSecureContext",
      "origin",
      "performance",
      "atob",
      "btoa",
      "clearInterval",
      "clearTimeout",
      "createImageBitmap",
      "fetch",
      "queueMicrotask",
      "setInterval",
      "setTimeout",
      "XMLHttpRequest",

      // networking
      "URL",
      "URLSearchParams",
      "Headers",
      "Request",
      "Response",
      "AbortController",
      "AbortSignal",
      "TextEncoder",
      "TextDecoder",

      // builtins
      "Object",
      "Array",
      "JSON",

      // Special cases for the pyodide globalThis
      "$$",
      "pyodide",
      "__name__",
      "__package__",
      "__path__",
      "__loader__",

      // Pyodide likes checking for lots of properties, like the .stack property to check if something is an error
      // https://github.com/pyodide/pyodide/blob/c8436c33a7fbee13e1ded97c0bbdaa7d635f2745/src/core/jsproxy.c#L1631
      "stack",
      "get",
      "set",
      "has",
      "size",
      "length",
      "then",
      "includes",
      "next",
      Symbol.iterator,
    ]);

    return manager.proxy && id
      ? wrapExcluder(manager.proxy.getObjectProxy(id), globalThis, noProxy)
      : globalThis;
  }

  private destroyToJsResult<T>(x: T): T {
    if (!this.pyodide || !x) return x;
    if (x instanceof this.pyodide.ffi.PyProxy) x.destroy();
    return x;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `../Kernel.harness.ts`.
import type { Expect, Invoke, Table } from "../../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { runTwoPieces, startOverAnUnreadableFile } from "../Kernel.harness";

declare namespace PyodideInstance {
  /**
   * A file that can't be read keeps no kernel from starting. The next one starts while
   * a program runs, and the Run that was given one that hadn't started never ended.
   */
  export type OverAnUnreadableFile = Expect<Invoke<typeof startOverAnUnreadableFile, ["data.txt"]>, "=", "started">;

  /**
   * The first piece reads `helper.py`, a classmate adds to it, and the second writes it
   * anew without reading it. In a notebook the second cell goes by what the first had
   * read, and by nothing that the kernel read since. Another program never knew the file.
   */
  export type WhatTheSecondGoesBy = Table<
    typeof runTwoPieces,
    [
      [args: ["cells"], expected: "a = 1\n"],
      [args: ["programs"], expected: "a = 1\nCLASSMATE = 2\n"],
    ]
  >;
}
