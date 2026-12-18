/**
 * What `Runner.svelte`'s test snippets are handed, as `h`. Imported by the
 * component as a type only, so it never reaches a build. A `.svelte.ts`
 * because the stand-in file below holds `$state`.
 */
import { Output } from "../kernels/python";
import { RunHistory } from "./runs.svelte";
import type { Execution } from "./Workspace.svelte";

export { frames, needsRealLayout } from "$lib/harness";

/**
 * A pool that never hands a kernel over.
 *
 * Most tests seed the runs they are about rather than starting one: what is
 * under test is how a log of finished runs is DRAWN, and booting a python
 * kernel to produce three lines of stdout would make each of these a
 * ten-second test of pyodide. The one test that does press Run is about the
 * moment BEFORE a kernel arrives, which is exactly what this pool is always in
 * the middle of.
 */
export const kernelPool = { use: () => new Promise<never>(() => {}) } as never;

const createExecution = (at: string, text: string, ok = true): Execution => ({
  at,
  outputs: [
    Output.make("stream", ok ? "out" : "err", text),
    ...(ok
      ? []
      : [
          Output.make("error", {
            ename: "ZeroDivisionError",
            evalue: "division by zero",
            traceback: [],
          }),
        ]),
  ],
  ok,
  transaction: `tx-${at}`,
});

/** Three runs of one file, which is the smallest history worth hiding. */
const THREE = () => [
  createExecution("2026-09-03T10:00:01.000Z", "first answer: 12\n"),
  createExecution("2026-09-03T10:00:09.000Z", "second answer: 40\n"),
  createExecution("2026-09-03T10:01:20.000Z", "third answer: 108\n"),
];

/**
 * A run whose whole point is the spacing inside it: banner letters that only
 * read as letters if the gaps between them survive, a line printed blank, and
 * a line printed indented.
 */
const SPACING = (): Execution => ({
  at: "2026-09-03T10:02:00.000Z",
  outputs: [
    Output.make("stream", "out", "FFFFFFF U     U NN   NN"),
    Output.make("stream", "out", "FF       UUUUU  NN   NN"),
    Output.make("stream", "out", ""),
    Output.make("stream", "out", "    indented by four"),
  ],
  ok: true,
  transaction: "tx-spaced",
});

/**
 * What `Runner` reads out of an open file, and nothing more.
 *
 * `executions` is `$state` because the component reads it to draw, and the
 * real `SharedTextFile` declares it the same way -- a plain array here would
 * pass the first render and then never change again.
 */
export class StandInSharedText {
  source = "print(108)";
  file = { path: "/home/pyodide/exercise.py" };
  id = "entry-1";
  executions = $state<Execution[]>([]);

  constructor(executions: Execution[]) {
    this.executions = executions;
  }
}

export const threeRuns = () => new StandInSharedText(THREE());
export const spacedRun = () => new StandInSharedText([SPACING()]);

/** Never remembered: a test that wrote the real key would decide what the
 *  next person to open the app sees. */
export const createForgetfulHistory = () => new RunHistory({ remember: false });

/** The real thing, reading and writing the real key. */
export const createRealHistory = () => new RunHistory();

export const executionsIn = (panel: HTMLElement): HTMLElement[] => [
  ...panel.querySelectorAll<HTMLElement>('[data-region="execution"]'),
];

export const regionIn = (panel: HTMLElement, region: string): HTMLElement => {
  const element = panel.querySelector<HTMLElement>(`[data-region="${region}"]`);
  if (!element) throw new Error(`no ${region} in the panel`);
  return element;
};

export const outputText = (panel: HTMLElement) =>
  (regionIn(panel, "outputs").textContent ?? "").trim();

/**
 * What the browser actually laid out, not what the DOM was handed.
 *
 * `textContent` cannot answer this question: it returns the source string
 * whatever the CSS does to it, so a log that collapses every run of spaces on
 * screen passes a `toContain` check with room to spare. A range around the
 * text measures the glyphs, so collapsed spacing shows up as a narrower line
 * -- which is the only place the bug was ever visible.
 */
export const measureLayout = (row: Element) => {
  const range = document.createRange();
  range.selectNodeContents(row);
  const { width, height } = range.getBoundingClientRect();
  return { width, height };
};

/** The lines of output themselves: the run headers carry a region, these do not. */
export const rowsOf = (panel: HTMLElement) => [
  ...regionIn(panel, "outputs").querySelectorAll<HTMLElement>(
    ":scope > div:not([data-region])",
  ),
];
