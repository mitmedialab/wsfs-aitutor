/** What `draw.ts`'s tests call. Imported by `draw.ts` as a type only. */
import { vi } from "vitest";
import type { Answered } from "./render.worker";

/** Files that take their time or can't be drawn; any other is a block that says what it is. */
const answerTo = (source: string): Answered | undefined =>
  source === "endless" ? undefined : source === "broken" ? { failure: "it is broken" } : { blocks: [{ html: source, line: 1, end: 1 }] };

/** `files` drawn at the same time by a worker that takes `loadsIn` ms to load: what each came to, and how many workers were started. */
export const drawnTogether = async (files: readonly string[], loadsIn = 0) => {
  let workers = 0;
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
    }
  }
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  vi.resetModules();
  try {
    const { draw } = await import("./draw");
    const drawn = files.map((file) =>
      draw(file).then(
        (blocks) => blocks.map(({ html }) => html).join(),
        (reason: Error) => reason.message,
      ),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    return { results: await Promise.all(drawn), workers };
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
};
