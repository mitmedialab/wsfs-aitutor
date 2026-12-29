/**
 * What runs a workspace's programs: a pool of warm Python kernels, a C, C++
 * and Go runner, and a way to run Python out of sight.
 *
 * Both kinds of kernel see the workspace's files through `filesystem`, with
 * the open files' override (`override.ts`) on top, and ask for `input()`
 * through whichever terminal is running them (`asking.ts`). A file's
 * terminal (`Runner.svelte`) leases from these; `runOutOfSight` is what an
 * add-on's `run` does (`handles.ts`).
 */
import { filesystem, type Workspace } from "../wsfs";
import type { FileOverride } from "../wsfs/adapters";
import { Kernel, Output } from "../kernels/python";
import { CppKernel } from "../kernels/cpp";
import fs from "../kernels/python/fs";
import { questions } from "./asking";
import { holding } from "./holding";
import { WarmPool } from "./pool";

const ROOT = "/home/pyodide";

/** Python kernels kept warm, each leased for one run and thrown away. */
export type KernelPool = WarmPool<Kernel>;

/**
 * What runs C, C++ and Go. Not a `WarmPool`: a C++ kernel is nothing until it
 * runs (the compiler is shared by the whole page), so there is nothing to
 * keep warm, and warming would cost every Python-only student a download.
 */
export type CppRunner = {
  use: <R>(use: (kernel: CppKernel) => Promise<R> | R) => Promise<R>;
  /** Fetch what running `path` needs now, as a file of its kind opens (`CppKernel.warm`). */
  warm?: (path: string) => void;
};

/** Python kernels over `workspace`'s files, warming from the moment this is called. */
export const kernelPoolFor = (
  workspace: Workspace,
  override: FileOverride,
): KernelPool =>
  new WarmPool<Kernel>({
    // Nothing until a Python file is opened or something asks to run one
    // (`Runner.svelte` warms it), then ONE kernel ready, and the next started
    // only when that one is taken: a Run is as quick as before, and a page at
    // rest holds one Pyodide (with numpy and matplotlib, if anything in the
    // workspace could want them) rather than two.
    lazy: true,
    spare: 1,
    // It started while there was no network, say.
    isUsable: (kernel) => !kernel.isBroken,
    /**
     * The kernel asks whichever terminal is running it, rather than the
     * browser.
     *
     * `window.prompt` was a modal over the whole page: it hid the output the
     * question was about, gave no sign of what had already been printed, and
     * left no trace afterwards of what was typed. A program that asks three
     * questions was three interruptions with nothing to read between them.
     * Now the question is drawn in the output itself, where the answer joins
     * the transcript in the order it happened -- see `Runner.svelte`.
     *
     * THE KERNEL IS NAMED THROUGH A HOLDER because it does not exist yet
     * when its own handler is written. Nothing calls this until a run is
     * under way, long after the assignment below.
     */
    create: () => {
      const slot: { kernel?: Kernel } = {};
      slot.kernel = new Kernel({
        fs: fs.readWrite({ ...filesystem(workspace, (wait) => holding.begin(slot.kernel, wait), override), root: ROOT }),
        input: (prompt) => questions.ask(slot.kernel, prompt),
        // A server out of reach, or a person thinking about an answer, is waited for until Stop.
        patience: { interval: 250, limit: Infinity },
        onStop: () => holding.withdraw(slot.kernel),
      });
      return slot.kernel;
    },
  });

/** C, C++, Go and Rust over `workspace`'s files: a kernel made for each use and disposed after it. */
export const cppRunnerFor = (
  workspace: Workspace,
  override: FileOverride,
): CppRunner => ({
  warm: (path) => CppKernel.warm(path),
  use: async (use) => {
    const slot: { kernel?: CppKernel } = {};
    slot.kernel = new CppKernel({
      fs: filesystem(workspace, (wait) => holding.begin(slot.kernel, wait), override),
      input: (prompt) => questions.ask(slot.kernel, prompt),
      onStop: () => holding.withdraw(slot.kernel),
    });
    try {
      return await use(slot.kernel);
    } finally {
      slot.kernel.dispose();
    }
  },
});

/**
 * Run `code` as `path` in a kernel from `pool`, out of sight: nothing in any
 * terminal, nothing recorded as a run.
 *
 * `input()` is answered from `inputs` in order (then with nothing), echoed
 * into the output as the terminal would. A run still going after `ms` is
 * interrupted, and `finished` says so; so is waiting more than three times
 * that for a kernel at all.
 */
export const runOutOfSight = async (
  pool: KernelPool,
  { code, path, inputs, ms }: { code: string; path: string; inputs: string[]; ms: number },
): Promise<{ outputs: Output.Specific[]; finished: boolean }> => {
  const outputs: Output.Specific[] = [];
  const answers = [...inputs];
  let finished = true;
  const lease = pool.use(async (kernel) => {
    questions.by(kernel, async (prompt) => {
      const answer = answers.shift() ?? "";
      outputs.push({ output_type: "stream", name: "stdout", text: prompt + answer } as Output.Specific);
      return answer;
    });
    const job = kernel.run({
      code,
      path,
      on: {
        output: (out) => void outputs.push(out),
        // A redrawn figure replaces its image rather than adding one.
        // By display id, not index: `outputs` also holds the `input()` echoes.
        update: (out) => {
          const i = outputs.findIndex((x) => Output.displayId(x) === Output.displayId(out));
          if (i >= 0) outputs[i] = out;
        },
      },
    });
    const timer = setTimeout(() => ((finished = false), job.interrupt()), ms);
    try {
      await job.result;
    } catch (reason) {
      outputs.push({
        output_type: "error",
        ename: "Error",
        evalue: reason instanceof Error ? reason.message : String(reason),
        traceback: [],
      } as unknown as Output.Specific);
    } finally {
      clearTimeout(timer);
      questions.by(kernel, undefined);
    }
  });
  // A kernel that cannot even be had (the runtime still downloading
  // on a slow line) is not waited on for ever either.
  await Promise.race([
    lease,
    new Promise((resolve) => setTimeout(() => ((finished = false), resolve(undefined)), ms * 3)),
  ]);
  return { outputs: [...outputs], finished };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `kernels.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { endBesideAClassmate, endWhileTheBackendIsAway } from "./kernels.harness";

declare namespace cppRunnerFor {
  /**
   * What a C++ program wrote waits for the backend, and the terminal is told so. Once
   * the program is stopped, nothing of it is written when the backend is back.
   */
  export type EndsWhileTheBackendIsAway = Table<
    typeof endWhileTheBackendIsAway,
    [
      [args: [isStopped: false], expected: { waited: "save one"; stillWaits: false; printed: []; one: "1 by the program\n"; two: "2 by the program\n" }],
      [
        args: [isStopped: true],
        expected: {
          waited: "save one";
          stillWaits: false;
          printed: [
            "Could not save one: The program was stopped before the server had answered, so one may not have been saved.",
            "Could not save two: the program was stopped.",
            "Stopped: the program was stopped",
          ];
          one: "1\n";
          two: "2\ntyped after Stop\n";
        },
      ],
    ]
  >;

  /** Each file goes back with what the program was given of it as it started, or with there having been none. */
  export type EndsBesideAClassmate = Expect<
    Invoke<typeof endBesideAClassmate, []>,
    "=",
    {
      printed: [
        "Could not save made: made was not saved: there is a file of that name, which the program hasn't read. What was written is in the file's History.",
        "Could not save closed: closed was not saved: somebody else had changed it. What was written is in the file's History.",
        "Could not save main.cpp: main.cpp was not saved: somebody else had changed it. What was written is in the file's History.",
      ];
      source: "int main() {}\n// CLASSMATE\n";
      closed: "a\nCLASSMATE\n";
      open: "a\nCLASSMATE\nrow\n";
      made: "CLASSMATE\n";
      inHistory: ["row\n", "a\nrow\n", "int main() {}\nrow\n"];
    }
  >;
}
