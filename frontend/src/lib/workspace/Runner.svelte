<!--
  @component
  The terminal under one file: Run and Stop (and Test, for a Rust file whose
  tests Run does not run), the file's runs and their output, and a prompt
  for `input()`. A run executes what is on screen, read through the
  workspace's filesystem, on a kernel leased from `kernelPool` (or
  `cppRunner` for C, C++, Go and Rust).
-->
<script lang="ts" module>
  import { Output } from "../kernels/python";

  /**
   * How a run ended, as anything downstream of it needs to know.
   *
   * `because` is there so that whoever reacts to a failure can say what
   * failed without going back to the outputs to work it out again.
   */
  export type Outcome = { ok: true } | { ok: false; because: string };

  const findError = (outputs: Output.Specific[]) =>
    outputs.find((output) => output.output_type === "error") as
      | Output.Error
      | undefined;

  const outcomeOf = (
    outputs: Output.Specific[],
    failure: string | undefined,
  ): Outcome => {
    if (failure !== undefined) return { ok: false, because: failure };
    const error = findError(outputs);
    if (error === undefined) return { ok: true };
    return { ok: false, because: `${error.ename}: ${error.evalue}` };
  };
</script>

<script lang="ts">
  /**
   * The terminal that belongs to one file.
   *
   * The kernel reads the workspace through the same filesystem the editor
   * writes to, so running a file runs what is on screen -- including imports
   * of siblings nobody has saved by hand.
   */
  import Square from "@lucide/svelte/icons/square";
  import Play from "@lucide/svelte/icons/play";
  import FlaskConical from "@lucide/svelte/icons/flask-conical";
  import Eraser from "@lucide/svelte/icons/eraser";
  import History from "@lucide/svelte/icons/history";
  import PanelBottomClose from "@lucide/svelte/icons/panel-bottom-close";
  import PanelBottomOpen from "@lucide/svelte/icons/panel-bottom-open";
  import { snippets } from "../kernels/python";
  import {
    CppKernel,
    runnable as isCpp,
    END_OF_INPUT,
  } from "../kernels/cpp";
  import { Button } from "../components/ui/button";
  import { Separator } from "../components/ui/separator";
  import type { CppRunner, KernelPool, SharedTextFile } from "./Workspace.svelte";
  import { RunHistory } from "./runs.svelte";
  import { questions } from "./asking";
  import { holding, type Show } from "./holding";
  import type Self from "./Runner.svelte";
  import type {
    Test,
    Widen,
  } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./Runner.harness.svelte";

  /**
   * The setting a terminal answers to when nobody handed it one -- a test, or
   * any other host of this component. At module scope rather than per panel so
   * that two files open side by side still agree, which is what makes this
   * read as a setting rather than as a property of one tab.
   */
  const alone = new RunHistory();

  let {
    kernelPool,
    cppRunner,
    sharedText,
    onRunEnd,
    onRun,
    runs,
    collapsed = false,
    onCollapse,
    gate,
  }: {
    /** Where Python kernels come from: one is leased per run, and thrown away after. */
    kernelPool: KernelPool;
    /** What C and C++ files run on; without it they are run as Python. */
    cppRunner?: CppRunner;
    /** The file to run: its text as on screen, and where its runs are kept. */
    sharedText: Pick<SharedTextFile, "source" | "executions"> & {
      file: { path: string };
      id?: string;
      /** Where its text changes, so what is offered (Test) follows what is typed. */
      editor?: Pick<NonNullable<SharedTextFile["editor"]>, "onDidChangeModelContent">;
    };
    /** Every run, as it ends. A refused run is not a run and is not reported. */
    onRunEnd?: (outcome: Outcome) => void;
    /**
     * Every run, as it STARTS, with the promise it will finish by.
     *
     * Handed the promise rather than the answer so a caller can wait on the
     * run without owning it -- recording it, say -- while the panel goes on
     * drawing output as it arrives.
     */
    onRun?: (runStart: {
      entry: string | undefined;
      at: string;
      result: Promise<Outcome>;
      /** What it has printed so far, and all of it once it has ended. */
      outputs: () => Output.Specific[];
    }) => void;
    /**
     * How much of this file's history to show -- ONE answer for the whole
     * workspace, so that a person who has asked for the latest run only gets
     * it in the next file they open too. See `runs.svelte.ts`.
     */
    runs?: RunHistory;
    /**
     * Whether this terminal has been shrunk to its header.
     *
     * Told rather than decided, because the height belongs to whoever laid
     * this out: the panel here is inside a splitter, and a terminal that hid
     * its own body would leave the space it was given empty rather than give
     * it back to the editor. `onCollapse` is the ask; this is the answer, and
     * it also arrives when somebody drags the splitter shut by hand.
     */
    collapsed?: boolean;
    /** Absent when nothing above can resize this, and then nothing is offered. */
    onCollapse?: (to: boolean) => void;
    /**
     * Whether running is allowed right now, held by whoever decides -- an
     * activity that opens and closes the program in stages. Read on every
     * run, so the keyboard is refused as well as the button. Absent: always.
     */
    gate?: { locked: boolean };
  } = $props();

  const cpp = $derived(cppRunner !== undefined && isCpp(sharedText.file.path));

  /** The compiler (or Go's interpreter) is a large download; start it when somebody opens such a file, not at their first Run. */
  $effect(() => {
    if (cpp) cppRunner?.warm?.(sharedText.file.path);
    // Python's pool starts nothing until somebody could run Python.
    else kernelPool.warm?.();
  });

  /**
   * Whether this file has tests that Run does not run: a Rust file with a
   * `main` and `#[test]`s too, as a Rustlings exercise is. Then Test runs
   * them, as `cargo test` would, and Run still runs `main`.
   *
   * KEPT, NOT DERIVED: the text is not reactive (it is the room's, or the
   * editor's), so it is read again each time the editor's content changes,
   * which a collaborator's typing does too.
   */
  let testable = $state(false);
  $effect(() => {
    const path = sharedText.file.path;
    const editor = sharedText.editor;
    if (!cpp) {
      testable = false;
      return;
    }
    const read = () => (testable = CppKernel.testable(path, sharedText.source));
    read();
    const subscription = editor?.onDidChangeModelContent(read);
    return () => subscription?.dispose();
  });

  const history = $derived(runs ?? alone);

  let runningJob = $state<{ interrupt: () => void } | undefined>(undefined);
  /** What the run waits for, when that is the server: a file of its that is not saved yet. */
  let wait = $state<Parameters<Show>[0]>(undefined);
  /** Stop has been pressed and the run has not ended yet. */
  let isStopping = $state(false);

  /**
   * A run that has been asked for but has no kernel yet.
   *
   * `runningJob` is the JOB, and there is no job until the pool hands over a
   * kernel -- which on a cold pool is seconds away, not microtasks. Without
   * this, pressing Run does nothing visible for that whole time, and with the
   * history hidden it leaves the PREVIOUS run's output on screen looking like
   * an answer to the button that was just pressed.
   */
  let isStarting = $state(false);

  /**
   * The run in progress, appended to as output arrives.
   *
   * Kept apart from `sharedText.executions` until it ends, so a run that is still
   * going does not look like a finished one to anything counting them.
   */
  let live = $state<Output.Specific[]>([]);
  let failure = $state<string | undefined>(undefined);

  /**
   * The question this run is waiting on, drawn at the end of its output.
   *
   * IN THE LOG RATHER THAN OVER IT. A modal asking "What is your name?" hides
   * the very lines that explain what is being asked for, and once it is
   * dismissed there is nothing left to say what was typed. Here the prompt
   * sits where the program printed it, the caret is on the same line, and the
   * answer stays in the transcript afterwards -- which is what a terminal is.
   */
  let question = $state<{ prompt: string; typedText: string } | undefined>(
    undefined,
  );

  /**
   * How the kernel is told the answer. Held apart from `question` because it
   * must be callable when the run is torn down without one -- see `answer`.
   */
  let deliverAnswer: ((text: string) => void) | undefined;

  /** Where to put the caret when a question appears. */
  let field = $state<HTMLInputElement | undefined>(undefined);
  $effect(() => {
    if (question !== undefined) field?.focus();
  });

  /**
   * Hand the answer back, and write the exchange down.
   *
   * ONE LINE FOR BOTH, which is the whole point: the program printed the
   * prompt and the person typed the reply, and in a terminal those share a
   * line. Two output chunks would stack them, so the pair is joined here and
   * emitted once, at the moment it actually happened.
   *
   * SAFE TO CALL WITH NOTHING WAITING. Stopping a run, or a panel going away,
   * leaves a kernel blocked on a question nobody will answer -- so the run's
   * teardown calls this too, and an empty line is what `input()` gets.
   */
  const answer = (text: string, echo = text) => {
    const pending = deliverAnswer;
    if (pending === undefined) return;
    deliverAnswer = undefined;
    const prompt = question?.prompt ?? "";
    question = undefined;
    live.push({ output_type: "stream", name: "stdout", text: prompt + echo });
    pending(text);
  };

  /**
   * Run what is on screen.
   *
   * EXPORTED, so that whoever mounted this can start a run without a click --
   * `FileView` binds the keyboard to it. A run that is already going is
   * refused rather than queued: the button says "Stop" while one is, and a
   * second kernel job over the same file is not what anybody meant by
   * pressing the key twice.
   *
   * `tests` runs the file's tests instead of its `main` (Test; see
   * `testable`). Only the C/C++/Go/Rust kernel knows the option.
   */
  export const run = async ({ tests = false }: { tests?: boolean } = {}) => {
    if (runningJob || isStarting || gate?.locked) return;
    failure = undefined;
    live = [];
    isStarting = true;
    const at = new Date().toISOString();
    /**
     * Read with the snapshot that `onRun` takes, nothing in between: what runs is what
     * the record says ran. A kernel can take many seconds to arrive, and what is typed
     * until then is not part of this run.
     */
    const code = sharedText.source;

    let resolveResult: (outcome: Outcome) => void = () => {};
    const result = new Promise<Outcome>((resolve) => (resolveResult = resolve));
    let finished: Output.Specific[] | undefined;
    onRun?.({ entry: sharedText.id, at, result, outputs: () => finished ?? live });

    /**
     * `.finally` and not only the assignment below: a pool that cannot hand
     * over a kernel at all never reaches the body, and a flag left set there
     * would refuse every later press of Run with no way to clear it.
     */
    const pool = (
      cpp && cppRunner ? cppRunner : kernelPool
    ) as unknown as {
      use: (
        use: (kernel: Pick<CppKernel, "run">) => Promise<void>,
      ) => Promise<void>;
    };
    let isOver = false;
    const end = () => {
      isOver = true;
      const outcome = outcomeOf(live, failure);
      /**
       * Oldest first, which is the order a log is read in: the newest is
       * at the bottom, where the eye already is.
       */
      sharedText.executions = [
        ...sharedText.executions,
        { at, outputs: live, ok: outcome.ok, failure },
      ];
      finished = live;
      live = [];
      failure = undefined;
      resolveResult(outcome);
      onRunEnd?.(outcome);
    };
    void pool
      .use(async (kernel) => {
        /**
         * This panel answers this kernel's questions, for as long as it holds
         * it. The pool leases a kernel exclusively, so there is exactly one
         * terminal that could sensibly be asked -- see `asking.ts`.
         */
        questions.by(
          kernel,
          (prompt) =>
            new Promise<string>((resolve) => {
              question = { prompt, typedText: "" };
              deliverAnswer = resolve;
            }),
        );

        holding.by(kernel, (one) => (wait = one));

        /**
         * Held apart from the call rather than written inline: the pool hands
         * over either kernel, and the C++ one has no `update` (it never draws
         * a figure), so a literal with one would not type-check against it.
         */
        const on = {
          /**
           * PUSHED, NOT COPIED. `live = [...live, output]` copies the whole
           * log for every line, which is quadratic -- and a loop that prints
           * fast enough made that the thing that killed the page.
           */
          output: (output: Output.Specific) => void live.push(output),
          /**
           * A figure drawn again -- an animation, `plt.pause` in a loop --
           * REPLACES its image, so it is one picture that changes rather than
           * a new one per frame. Found by display id, not by the index the
           * kernel passes: `live` also holds the `input()` exchanges that
           * `answer` writes, which the kernel's own list does not.
           */
          update: (output: Output.Specific) => {
            const i = live.findIndex(
              (x) => Output.displayId(x) === Output.displayId(output),
            );
            if (i >= 0) live[i] = output;
          },
        };
        const job = kernel.run({
          code,
          path: sharedText.file.path,
          on,
          ...(cpp && tests ? { tests } : {}),
        });
        runningJob = job;
        isStarting = false;
        try {
          await job.result;
        } catch (reason) {
          failure = reason instanceof Error ? reason.message : String(reason);
        } finally {
          /**
           * A run that ended while a question was up -- stopped, or crashed --
           * must not leave the field on screen or the kernel waiting.
           */
          answer("");
          questions.by(kernel, undefined);
          holding.by(kernel, undefined);
          wait = undefined;
          runningJob = undefined;
          isStopping = false;
          end();
        }
      })
      .catch((reason) => {
        if (isOver) throw reason;
        // There was no kernel to be had.
        failure = reason instanceof Error ? reason.message : String(reason);
        end();
      })
      .finally(() => (isStarting = false));
  };

  /**
   * Following the newest output, unless the person has scrolled away from it.
   *
   * A log that pulls you back to the bottom while you are reading something
   * further up is worse than one that does not follow at all.
   */
  let view = $state<HTMLElement | undefined>(undefined);
  let isFollowing = $state(true);

  const updateFollowing = () => {
    const element = view;
    if (element === undefined) return;
    isFollowing = element.scrollHeight - element.clientHeight - element.scrollTop < 24;
  };

  $effect(() => {
    /** Read so this runs again as output arrives -- and when hiding the
     *  earlier runs changes what the bottom of the log is. */
    void sharedText.executions.length;
    void live.length;
    void history.onlyLatest;
    if (isFollowing && view !== undefined) view.scrollTop = view.scrollHeight;
  });

  /**
   * NOT WHILE A RUN IS GOING. `live` is the run's record as well as what is
   * on screen: emptied mid-run, the output before the press was never saved,
   * and the run was stored starting partway through (seen in a class: runs
   * whose saved output began at the second or third prompt). The button is
   * disabled then too; this guards the keyboard.
   */
  const clearRuns = () => {
    if (runningJob !== undefined || isStarting) return;
    sharedText.executions = [];
    live = [];
    failure = undefined;
  };

  const anything = $derived(sharedText.executions.length > 0 || live.length > 0);

  /**
   * Every run with the number it is known by.
   *
   * Paired BEFORE anything is hidden, because the number is a run's position
   * in the file's whole history and not its position in what happens to be on
   * screen -- hiding the first nine and calling the tenth "Run 1" would say
   * the history had been thrown away, which is exactly what did not happen.
   */
  const numberedExecutions = $derived(
    sharedText.executions.map((execution, index) => ({
      execution,
      run: index + 1,
    })),
  );

  /** Asked for, whether or not a kernel has answered yet. */
  const isActive = $derived(isStarting || runningJob !== undefined || live.length > 0);

  /**
   * With the history hidden, a run that has STARTED is the most recent one --
   * so the finished run above it goes as soon as the button is pressed rather
   * than sitting there beside the new output looking like part of it.
   */
  const shownExecutions = $derived(
    history.onlyLatest && isActive ? [] : history.selectShown(numberedExecutions),
  );
</script>

<!--
  A COLUMN THAT MAY BE NARROWER THAN WHAT IS IN IT.

  The implicit column a grid makes for itself is `auto`, and `auto` will not go
  below the widest thing inside -- so the header's row of buttons and the
  file's path set the width of this whole panel, and in a narrow one the
  controls at its right-hand end went out past the edge where nothing could
  press them. `minmax(0, 1fr)` is the same column with permission to shrink,
  which hands the shrinking to the one item built for it: the path truncates.
-->
<section
  class="bg-sidebar grid h-full min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] border-t"
  data-region="runner"
>
  <!-- `min-h-9` rather than `h-9`: the labels on these grow with the
       panel's text size, and a row that cannot is a row that clips them. -->
  <header class="flex min-h-9 shrink-0 items-center gap-1 px-2">
    {#if runningJob}
      <!--
        ANSWERED BEFORE IT IS INTERRUPTED, and the order is the point.
        A program sitting at `input()` has its worker parked in a blocking
        call waiting for this page to reply; interrupting it there means the
        channel gives up on us and raises inside Emscripten's `read`, which
        logs a fault nobody can act on. Replying first lets the read finish
        the ordinary way, and the interrupt then lands where interrupts
        normally land -- between two bytecodes.

        Harmless when nothing is being asked: `answer` does nothing without a
        question waiting.
      -->
      <Button
        size="xs"
        variant="destructive"
        disabled={isStopping}
        onclick={() => {
          answer("");
          isStopping = true;
          runningJob?.interrupt();
        }}
      >
        <Square />
        {isStopping ? "Stopping…" : "Stop"}
      </Button>
    {:else}
      <Button
        size="xs"
        onclick={() => run()}
        disabled={isStarting || gate?.locked}
        data-region="run"
      >
        <Play />
        Run
      </Button>
      {#if testable}
        <!-- Beside Run, not instead of it: `main` is still what Run runs. -->
        <Button
          size="xs"
          variant="outline"
          title="Run this file's tests instead of main, as cargo test does"
          onclick={() => run({ tests: true })}
          disabled={isStarting || gate?.locked}
          data-region="run-tests"
        >
          <FlaskConical />
          Test
        </Button>
      {/if}
    {/if}
    <Button
      size="xs"
      variant="ghost"
      onclick={clearRuns}
      disabled={!anything || runningJob !== undefined || isStarting}
      data-region="clear"
    >
      <Eraser />
      Clear
    </Button>
    <Separator orientation="vertical" class="mx-1 h-4" />
    <span
      class="text-muted-foreground min-w-0 flex-1 truncate font-mono text-(length:--text-2xs-mono)"
    >
      {sharedText.file.path}
    </span>
    <!--
      SAYS WHAT IS ON SCREEN, not what pressing it does.

      A control labeled "Latest only" that is showing every run is a control
      nobody can read the state of without pressing it, and pressing it is the
      thing they were trying to decide about. `aria-pressed` carries the same
      fact to a reader who is not looking at the label.
    -->
    <Button
      size="xs"
      variant="ghost"
      class="shrink-0"
      aria-pressed={history.onlyLatest}
      title={history.onlyLatest
        ? "Showing the most recent run only. Show every run of this file."
        : "Showing every run of this file. Show the most recent one only."}
      onclick={() => (history.onlyLatest = !history.onlyLatest)}
      data-region="run-history"
    >
      <History />
      {history.onlyLatest ? "Latest run" : "All runs"}
    </Button>
    {#if onCollapse}
      <Button
        size="icon-xs"
        variant="ghost"
        class="shrink-0"
        aria-expanded={!collapsed}
        title={collapsed ? "Show the output again" : "Minimize the output"}
        onclick={() => onCollapse(!collapsed)}
        data-region="run-collapse"
      >
        {#if collapsed}
          <PanelBottomOpen />
        {:else}
          <PanelBottomClose />
        {/if}
      </Button>
    {/if}
  </header>
  <!--
    Taken out of the tree while it is shut rather than merely clipped: a log
    that is still laid out inside a row-high panel is a log that can still be
    scrolled, and a stray wheel gesture over the header would move something
    nobody can see.
  -->
  <!--
    NO `whitespace-pre-wrap` ON THE LOG ITSELF, because the log is a stack of
    blocks and the gaps between them are Svelte's, not the program's. Markup
    laid out over several lines leaves a space between each pair of children,
    and under `pre-wrap` a space between two blocks is a line -- a blank one
    the program never printed, under every run header. Each line of output
    carries its own `pre-wrap` instead (see the kernel's output snippets), so
    the fidelity is where the text is and the gaps stay gaps.
  -->
  <output
    bind:this={view}
    onscroll={updateFollowing}
    hidden={collapsed}
    class="block overflow-auto px-3 pb-3 font-mono text-(length:--text-xs-mono) leading-relaxed"
    data-region="outputs"
  >
    {#each shownExecutions as { execution, run } (execution.at + run)}
      <!-- Delineated, because three runs' output in a row reads as one
           confusing run. The header is what says where each one began. -->
      <div
        class="text-muted-foreground mt-3 flex items-center gap-2 border-t pt-1 text-(length:--text-2xs) first:mt-0 first:border-t-0"
        data-region="execution"
        data-ok={execution.ok}
        data-run={run}
      >
        <span>Run {run}</span>
        <span>{execution.at.slice(11, 19)}</span>
        {#if !execution.ok}
          <span class="text-destructive">ended with an error</span>
        {/if}
      </div>
      {#each execution.outputs as output}
        {@render snippets.output.any(output)}
      {/each}
      <!-- Only when the outputs did not already say it: a kernel that raised
           reports it as an output AND rejects the job. -->
      {#if execution.failure && findError(execution.outputs) === undefined}
        <span class="text-destructive block whitespace-pre-wrap"
          >{execution.failure}</span
        >
      {/if}
    {/each}

    {#if isActive}
      <div
        class="text-muted-foreground mt-3 flex items-center gap-2 border-t pt-1 text-(length:--text-2xs) first:mt-0 first:border-t-0"
        data-region="execution"
        data-ok="running"
      >
        <span>Run {sharedText.executions.length + 1}</span>
        <span>{wait === undefined ? "running…" : `waiting to ${wait.doing} ${wait.path}: the server hasn't answered yet`}</span>
      </div>
      {#each live as output}
        {@render snippets.output.any(output)}
      {/each}

      <!--
        THE QUESTION, ON THE LINE THE PROGRAM PRINTED IT ON. The prompt and the
        field share a row and the same type, so what a person types continues
        the program's own line rather than answering it from somewhere else --
        which is what makes this read as a terminal instead of a form.

        The field carries no border or background of its own for the same
        reason: the only thing marking it is the caret, exactly as in a shell.
      -->
      {#if question}
        <form
          class="flex min-w-0 items-baseline"
          data-region="stdin"
          onsubmit={(event) => {
            event.preventDefault();
            answer(question?.typedText ?? "");
          }}
        >
          <label class="contents">
            <span class="sr-only">The program is asking for input</span>
            {#if question.prompt}
              <span style="white-space: pre-wrap">{question.prompt}</span>
            {/if}
            <!--
              `min-w-0 flex-1` so a long answer scrolls inside the row instead
              of pushing the log sideways.
            -->
            <input
              bind:this={field}
              bind:value={question.typedText}
              onkeydown={(event) => {
                // End of input, as at a terminal. Only a C++ program can
                // read "until there is no more", so only it is offered this.
                if (cpp && event.ctrlKey && event.key === "d") {
                  event.preventDefault();
                  answer(END_OF_INPUT, question?.typedText ?? "");
                }
              }}
              class="min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-(length:--text-xs-mono) outline-none"
              data-region="stdin-field"
              autocomplete="off"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
            />
          </label>
        </form>
      {/if}
    {/if}

    {#if !anything && !isActive}
      <span class="text-muted-foreground italic">Run to see output.</span>
    {/if}
  </output>
</section>

<!--
  TESTS. A log of finished runs, seeded rather than run (see
  `Runner.harness.svelte.ts` for why no kernel is ever started).
-->

<!-- Every run is shown until somebody asks otherwise. -->
{#snippet everyRunShown(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 260px; width: 520px">
    <Runner kernelPool={h.kernelPool} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.frames(2);
    const executions = h.executionsIn(pocket.panel);
    note(`drawn: ${executions.map((one) => one.dataset.run).join(", ")}`);
    await capture(pocket.panel);

    expect(executions.length).toBe(3);
    expect(h.outputText(pocket.panel)).toContain("first answer: 12");
    expect(h.outputText(pocket.panel)).toContain("third answer: 108");
    // The label says what is on screen, so it reads "All runs" here.
    expect(
      (h.regionIn(pocket.panel, "run-history").textContent ?? "").trim(),
    ).toBe("All runs");
  })}
{/snippet}

<!-- The toggle leaves the most recent run and hides the rest. -->
{#snippet latestOnly(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 260px; width: 520px">
    <Runner kernelPool={h.kernelPool} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.frames(2);
    await user.click(h.regionIn(pocket.panel, "run-history"));
    await h.frames(2);

    const executions = h.executionsIn(pocket.panel);
    note(`drawn: ${executions.map((one) => one.dataset.run).join(", ")}`);
    await capture(pocket.panel);

    expect(executions.length).toBe(1);
    // STILL CALLED RUN 3. The number is a run's place in the file's history,
    // and renumbering the survivor "Run 1" would say the first two had been
    // thrown away -- which is the difference between hiding and clearing.
    expect(executions[0]?.dataset.run).toBe("3");
    expect(h.outputText(pocket.panel)).toContain("third answer: 108");
    expect(h.outputText(pocket.panel)).not.toContain("first answer: 12");
    // Nothing was destroyed: the file still holds all three.
    expect(sharedText.executions.length).toBe(3);
    expect(runs.onlyLatest).toBe(true);
  })}
{/snippet}

<!-- Turning it back off brings the earlier runs back. -->
{#snippet latestOnlyIsReversible(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 260px; width: 520px">
    <Runner kernelPool={h.kernelPool} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, capture, user }) => {
    await h.frames(2);
    runs.onlyLatest = true;
    await h.frames(2);
    expect(h.executionsIn(pocket.panel).length).toBe(1);

    await user.click(h.regionIn(pocket.panel, "run-history"));
    await h.frames(2);

    await capture(pocket.panel);
    expect(h.executionsIn(pocket.panel).length).toBe(3);
    expect(h.outputText(pocket.panel)).toContain("first answer: 12");
  })}
{/snippet}

<!-- Minimizing hides the log and offers the way back. -->
{#snippet minimizing(
  Runner: typeof Self,
  pocket: { panel: HTMLElement; collapsed: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 260px; width: 520px">
    <Runner
      kernelPool={h.kernelPool}
      sharedText={sharedText as never}
      {runs}
      collapsed={pocket.collapsed}
      onCollapse={(to) => (pocket.collapsed = to)}
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.frames(2);
    await user.click(h.regionIn(pocket.panel, "run-collapse"));
    await h.frames(2);

    note(`collapsed: ${pocket.collapsed}`);
    await capture(pocket.panel);

    expect(pocket.collapsed).toBe(true);
    // OUT OF THE TREE, not merely clipped. A log still laid out inside a
    // row-high panel is a log a stray wheel gesture can scroll.
    expect(h.regionIn(pocket.panel, "outputs").hidden).toBe(true);
    // The run controls stay reachable, which is what makes this a minimize
    // rather than a close.
    expect(pocket.panel.querySelector('[data-region="run"]')).not.toBe(null);
  })}
{/snippet}

<!--
  Pressing Run clears the run it is replacing, before any kernel answers.
  THE PREVIOUS RUN GOES AS THE BUTTON IS PRESSED, not when the first line of
  output arrives. A cold pool is seconds away from a kernel, and for all of
  those seconds the old answer would otherwise sit there reading as the new
  one.
-->
{#snippet runReplacesTheLatest(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 200px; width: 520px">
    <Runner kernelPool={h.kernelPool} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    runs.onlyLatest = true;
    await h.frames(2);
    expect(h.executionsIn(pocket.panel).length).toBe(1);

    await user.click(h.regionIn(pocket.panel, "run"));
    await h.frames(2);

    const executions = h.executionsIn(pocket.panel);
    note(`while starting: ${h.outputText(pocket.panel)}`);
    await capture(pocket.panel);

    expect(executions.length).toBe(1);
    expect(executions[0]?.dataset.ok).toBe("running");
    expect(h.outputText(pocket.panel)).not.toContain("third answer: 108");
    // And the button refuses a second press while it waits.
    expect(h.regionIn(pocket.panel, "run").hasAttribute("disabled")).toBe(true);
  })}
{/snippet}

<!--
  A narrow panel keeps its controls and gives up the path instead. The file's
  path is the one thing in this row a person can do without -- it is written
  on the tab above them -- so it is the one that gives way. A control pushed
  off the end is a control that cannot be pressed. Measured, so a real
  browser.
-->
{#snippet narrowKeepsControls(
  Runner: typeof Self,
  pocket: { panel: HTMLElement; collapsed: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 200px; width: 300px">
    <Runner
      kernelPool={h.kernelPool}
      sharedText={sharedText as never}
      {runs}
      collapsed={pocket.collapsed}
      onCollapse={(to) => (pocket.collapsed = to)}
    />
  </div>
  {test(async ({ expect, note, capture, context }) => {
    h.needsRealLayout(context, "it measures where the controls end");
    await h.frames(2);

    const edge = pocket.panel.getBoundingClientRect().right;
    const collapse = h
      .regionIn(pocket.panel, "run-collapse")
      .getBoundingClientRect();
    note(`panel ends at ${Math.round(edge)}, controls at ${Math.round(collapse.right)}`);
    await capture(pocket.panel);

    expect(edge).toBeGreaterThan(0);
    expect(collapse.right).toBeLessThanOrEqual(Math.ceil(edge));
    expect(
      h.regionIn(pocket.panel, "run-history").getBoundingClientRect().right,
    ).toBeLessThanOrEqual(Math.ceil(edge));
  })}
{/snippet}

<!--
  The setting outlives the panel that set it. The class rather than the
  component, because what is under test is the one thing a rendered panel
  cannot show: that the answer survives the page. Written and read through the
  real key, and put back afterwards -- a test that left this on would change
  what the next person sees.
-->
{#snippet settingIsRemembered(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.threeRuns()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 120px; width: 420px">
    <Runner kernelPool={h.kernelPool} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, note }) => {
    const before = h.createRealHistory();
    const was = before.onlyLatest;
    try {
      before.onlyLatest = !was;
      const after = h.createRealHistory();
      note(`kept ${before.onlyLatest} across a fresh read`);
      expect(after.onlyLatest).toBe(!was);
    } finally {
      before.onlyLatest = was;
    }
    expect(h.createRealHistory().onlyLatest).toBe(was);
  })}
{/snippet}

<!--
  A Rustlings exercise has a main and tests: Run runs main, and Test, beside
  it, runs the tests (the kernel compiles them with --test, as cargo test).
-->
{#snippet rustlingsOffersTest(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.rustFile(h.RUSTLINGS)}
  {@const { cppRunner, requests } = h.createRecordingRunner()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 200px; width: 520px">
    <Runner kernelPool={h.kernelPool} {cppRunner} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.frames(2);
    await capture(pocket.panel);
    await user.click(h.regionIn(pocket.panel, "run-tests"));
    await h.frames(2);
    await user.click(h.regionIn(pocket.panel, "run"));
    await h.frames(2);
    note(`asked: ${JSON.stringify(requests.map(({ tests }) => tests ?? "main"))}`);

    expect(requests.map(({ path, tests }) => [path, tests])).toEqual([
      ["/main.rs", true],
      ["/main.rs", undefined],
    ]);
    expect(sharedText.executions.length).toBe(2);
  })}
{/snippet}

<!--
  What runs is what was on screen at the press, which is what the run is
  recorded against, however long the kernel takes to arrive.
-->
{#snippet runsWhatWasThereAtThePress(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.rustFile("fn main() {}\n")}
  {@const { cppRunner, requests, arrive } = h.createLateRunner()}
  {@const recorded = [] as string[]}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 120px; width: 520px">
    <Runner
      kernelPool={h.kernelPool}
      {cppRunner}
      sharedText={sharedText as never}
      {runs}
      onRun={() => void recorded.push(sharedText.source)}
    />
  </div>
  {test(async ({ expect, user }) => {
    await h.frames(2);
    await user.click(h.regionIn(pocket.panel, "run"));
    sharedText.type("fn main() { typed_since(); }\n");
    arrive();
    await h.frames(2);
    expect(requests.map(({ code }) => code)).toEqual(["fn main() {}\n"]);
    expect(recorded).toEqual(["fn main() {}\n"]);
  })}
{/snippet}

<!--
  Test is offered only where Run would not run the tests: not for a Rust file
  with a main and no tests, nor one of tests and no main (Run runs those), nor
  for another language.
-->
{#snippet testOnlyWhereRunDoesNot(
  Runner: typeof Self,
  pocket: { main: HTMLElement; tests: HTMLElement; python: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const { cppRunner } = h.createRecordingRunner()}
  {@const runs = h.createForgetfulHistory()}
  {@const onlyMain = h.rustFile('fn main() {\n    println!("hi");\n}\n')}
  {@const onlyTests = h.rustFile("#[test]\nfn adds() {\n    assert_eq!(2 + 2, 4);\n}\n", "/lib.rs")}
  {@const python = h.rustFile("def main():\n    pass\n# #[test]\n", "/main.py")}
  <div bind:this={pocket.main} style="height: 120px; width: 520px">
    <Runner kernelPool={h.kernelPool} {cppRunner} sharedText={onlyMain as never} {runs} />
  </div>
  <div bind:this={pocket.tests} style="height: 120px; width: 520px">
    <Runner kernelPool={h.kernelPool} {cppRunner} sharedText={onlyTests as never} {runs} />
  </div>
  <div bind:this={pocket.python} style="height: 120px; width: 520px">
    <Runner kernelPool={h.kernelPool} {cppRunner} sharedText={python as never} {runs} />
  </div>
  {test(async ({ expect }) => {
    await h.frames(2);
    for (const panel of [pocket.main, pocket.tests, pocket.python]) {
      expect(panel.querySelector('[data-region="run"]')).not.toBe(null);
      expect(panel.querySelector('[data-region="run-tests"]')).toBe(null);
    }
  })}
{/snippet}

<!--
  The offer follows what is typed: tests added to a file with a main bring
  Test, and taken out again they take it away. The text is read again as the
  editor's content changes, since the text itself is not reactive.
-->
{#snippet testFollowsTyping(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.rustFile("fn main() {}\n")}
  {@const { cppRunner } = h.createRecordingRunner()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 120px; width: 520px">
    <Runner kernelPool={h.kernelPool} {cppRunner} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, capture }) => {
    await h.frames(2);
    expect(pocket.panel.querySelector('[data-region="run-tests"]')).toBe(null);

    sharedText.type(h.RUSTLINGS);
    await h.frames(2);
    await capture(pocket.panel);
    expect(pocket.panel.querySelector('[data-region="run-tests"]')).not.toBe(null);

    sharedText.type("fn main() {}\n");
    await h.frames(2);
    expect(pocket.panel.querySelector('[data-region="run-tests"]')).toBe(null);
  })}
{/snippet}

<!--
  The log prints the spaces the program printed. FIVE SPACES ARE FIVE SPACES.
  Under `white-space: pre-line` -- what this log used to be drawn with --
  every run of spaces collapses to one, so `print("U     U")` arrives as
  "U U" and any banner, table or indent the program drew is quietly
  flattened. The measurement is the assertion: the same string with its
  spacing collapsed is measurably narrower. So a real browser.
-->
{#snippet spacesSurvive(
  Runner: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const sharedText = h.spacedRun()}
  {@const runs = h.createForgetfulHistory()}
  <div bind:this={pocket.panel} style="height: 260px; width: 520px">
    <Runner kernelPool={h.kernelPool} sharedText={sharedText as never} {runs} />
  </div>
  {test(async ({ expect, note, capture, context }) => {
    await h.frames(2);
    const rows = h.rowsOf(pocket.panel);
    const banner = rows[0]!;
    const blank = rows[2]!;
    const indentedRow = rows[3]!;
    note(`rows: ${rows.map((r) => JSON.stringify(r.textContent)).join(" ")}`);

    // What the DOM holds, which jsdom can check as well as a browser.
    expect(banner.textContent).toBe("FFFFFFF U     U NN   NN");
    // A line printed blank is a line, and an empty box is nothing at all.
    expect(blank.textContent).toBe("");
    // And the indent that starts a line survives too -- `pre-line` drops it
    // along with every other run of spaces.
    expect(indentedRow.textContent).toBe("    indented by four");

    h.needsRealLayout(context, "it measures the laid-out width of the lines");
    await capture(pocket.panel);
    expect(getComputedStyle(banner).whiteSpace).toBe("pre-wrap");
    const width = h.measureLayout(banner).width;
    const probe = banner.cloneNode(true) as HTMLElement;
    probe.style.whiteSpace = "pre-line";
    banner.parentElement!.append(probe);
    const collapsed = h.measureLayout(probe).width;
    probe.remove();
    note(`banner: ${width.toFixed(1)}px laid out, ${collapsed.toFixed(1)}px collapsed`);
    expect(width > collapsed).toBe(true);
    expect(blank.getBoundingClientRect().height > 0).toBe(true);
    expect(h.measureLayout(indentedRow).width > h.measureLayout(blank).width).toBe(true);
  })}
{/snippet}
