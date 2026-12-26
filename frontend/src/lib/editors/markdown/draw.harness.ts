/** What `draw.ts`'s tests call. Imported by `draw.ts` as a type only. */
import { vi } from "vitest";
import { startDrawer } from "./draw";
import type { Answered } from "./render.worker";

/** Files that take their time or can't be drawn; any other is a block that says what it is. */
const answerTo = (source: string): Answered | undefined =>
  source === "endless" ? undefined : source === "broken" ? { failure: "it is broken" } : { blocks: [{ html: source, line: 1, end: 1 }] };

/**
 * `files` drawn one after another, by workers that take `loadsIn` ms to load,
 * with nothing to draw for `rests` ms after each, and the preview closed: what
 * each came to and how long it is said to have taken, and how many workers
 * were started and ended.
 */
export const drawnInTurn = async (files: readonly string[], loadsIn = 0, rests = 0) => {
  let [workers, ended] = [0, 0];
  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void;
    #isEnded = false;
    constructor() {
      workers += 1;
      this.#say("ready", loadsIn);
    }
    #say(data: unknown, after: number) {
      setTimeout(() => this.#isEnded || this.onmessage?.({ data }), after);
    }
    postMessage(source: string) {
      const answer = answerTo(source);
      if (answer) this.#say(answer, 10);
    }
    terminate() {
      this.#isEnded = true;
      ended += 1;
    }
  }
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  try {
    const { draw, took: lastTook, end } = startDrawer();
    const [results, took]: [string[], number[]] = [[], []];
    for (const [at, file] of files.entries()) {
      void draw(file).then(
        (blocks) => results.push(blocks.map(({ html }) => html).join()),
        (reason: Error) => results.push(reason.message),
      );
      for (let ms = 0; results.length === at && ms < 120_000; ms += 100) await vi.advanceTimersByTimeAsync(100);
      took.push(lastTook());
      await vi.advanceTimersByTimeAsync(rests);
    }
    end();
    return { results, took, workers, ended };
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
};
