/**
 * `render`, in a worker, so that drawing a file never holds up typing in it: a
 * file of 200 KB takes about a second.
 *
 * EACH PREVIEW HAS ITS OWN, ended with it, and A FILE IS GIVEN UP ON after
 * `LIMIT_MS`: there are files, not large, that no reader of Markdown gets
 * through (a table of 3,000 columns, 20,000 of `_*`). One of them then holds
 * up nobody's preview but its own.
 *
 * A worker holds about 40 MB, so one that has had nothing to draw for
 * `IDLE_MS` is ended too, and the next drawing starts another.
 */
import type { Block } from "./render";
import type { Answered } from "./render.worker";

const LIMIT_MS = 10_000;
const IDLE_MS = 30_000;

const whyOf = ({ message }: ErrorEvent) => new Error(message || "What draws Markdown could not be loaded");

/** What draws for one preview, a file at a time: `draw` again once the last is settled, and `end` when it closes. */
export type Drawer = {
  /** `source`, a Markdown file, as its blocks. Rejects when it can't be drawn, or not in time. */
  draw: (source: string) => Promise<Block[]>;
  /** How many ms the last drawing took, or was given. Loading what draws is not the file's, and is left out. */
  took: () => number;
  end: () => void;
};

export const startDrawer = (): Drawer => {
  let worker: Worker | undefined;
  /** What ends the worker: the limit while it draws, and how long it may be idle after. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [began, took] = [0, 0];
  const end = () => {
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
  };
  const draw = (source: string) =>
    new Promise<Block[]>((resolve, reject) => {
      took = 0;
      const giveUp = (why: Error) => {
        end();
        reject(why);
      };
      const ask = () => {
        began = performance.now();
        timer = setTimeout(() => {
          took = LIMIT_MS;
          giveUp(new Error("It takes too long to draw"));
        }, LIMIT_MS);
        worker?.postMessage(source);
      };
      clearTimeout(timer);
      const isLoaded = worker !== undefined;
      worker ??= new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" });
      worker.onerror = (event) => giveUp(whyOf(event));
      worker.onmessage = ({ data }: MessageEvent<Answered | "ready">) => {
        // Loading takes a while over a slow connection, and is no fault of the file's.
        if (data === "ready") return ask();
        clearTimeout(timer);
        timer = setTimeout(end, IDLE_MS);
        took = performance.now() - began;
        if ("blocks" in data) resolve(data.blocks);
        else reject(new Error(data.failure));
      };
      if (isLoaded) ask();
    });
  return { draw, took: () => took, end };
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { drawnInTurn } from "./draw.harness";

declare namespace startDrawer {
  /** What becomes of files drawn one after another, and of the workers it took. */
  export type Turns = Table<
    typeof drawnInTurn,
    [
      [args: [files: ["one", "two"]], expected: { results: ["one", "two"]; took: [10, 10]; workers: 1; ended: 1 }],
      /** the one that never ends is ended, and the next gets another worker */
      [args: [files: ["endless", "two"]], expected: { results: ["It takes too long to draw", "two"]; took: [10_000, 10]; workers: 2; ended: 2 }],
      [args: [files: ["broken", "two"]], expected: { results: ["it is broken", "two"]; took: [10, 10]; workers: 1; ended: 1 }],
      /** half a minute with nothing to draw is as long as one is kept */
      [args: [files: ["one", "two"], loadsIn: 0, rests: 20_000], expected: { results: ["one", "two"]; took: [10, 10]; workers: 1; ended: 1 }],
      [args: [files: ["one", "two"], loadsIn: 0, rests: 40_000], expected: { results: ["one", "two"]; took: [10, 10]; workers: 2; ended: 2 }],
      /** a minute to load is not the file's to answer for */
      [args: [files: ["one"], loadsIn: 60_000], expected: { results: ["one"]; took: [10]; workers: 1; ended: 1 }],
    ]
  >;
}
