/**
 * `render`, in a worker, so that drawing a file never holds up typing in it: a
 * file of 200 KB takes about a second.
 *
 * EACH PREVIEW HAS ITS OWN, ended with it, and A FILE IS GIVEN UP ON after
 * `LIMIT_MS`: there are files, not large, that no reader of Markdown gets
 * through (a table of 3,000 columns, 20,000 of `_*`). One of them then holds
 * up nobody's preview but its own.
 */
import type { Block } from "./render";
import type { Answered } from "./render.worker";

const LIMIT_MS = 10_000;

const whyOf = ({ message }: ErrorEvent) => new Error(message || "What draws Markdown could not be loaded");

/** What draws for one preview, a file at a time: `draw` again once the last is settled, and `end` when it closes. */
export type Drawer = {
  /** `source`, a Markdown file, as its blocks. Rejects when it can't be drawn, or not in time. */
  draw: (source: string) => Promise<Block[]>;
  end: () => void;
};

export const startDrawer = (): Drawer => {
  let worker: Worker | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    clearTimeout(limit);
    worker?.terminate();
    worker = undefined;
  };
  const draw = (source: string) =>
    new Promise<Block[]>((resolve, reject) => {
      const giveUp = (why: Error) => {
        end();
        reject(why);
      };
      const ask = () => {
        limit = setTimeout(giveUp, LIMIT_MS, new Error("It takes too long to draw"));
        worker?.postMessage(source);
      };
      const isLoaded = worker !== undefined;
      worker ??= new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" });
      worker.onerror = (event) => giveUp(whyOf(event));
      worker.onmessage = ({ data }: MessageEvent<Answered | "ready">) => {
        // Loading takes a while over a slow connection, and is no fault of the file's.
        if (data === "ready") return ask();
        clearTimeout(limit);
        if ("blocks" in data) resolve(data.blocks);
        else reject(new Error(data.failure));
      };
      if (isLoaded) ask();
    });
  return { draw, end };
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { drawnInTurn } from "./draw.harness";

declare namespace startDrawer {
  /** What becomes of files drawn one after another, and of the workers it took. */
  export type Turns = Table<
    typeof drawnInTurn,
    [
      [args: [files: ["one", "two"]], expected: { results: ["one", "two"]; workers: 1; ended: 1 }],
      /** the one that never ends is ended, and the next gets another worker */
      [args: [files: ["endless", "two"]], expected: { results: ["It takes too long to draw", "two"]; workers: 2; ended: 2 }],
      [args: [files: ["broken", "two"]], expected: { results: ["it is broken", "two"]; workers: 1; ended: 1 }],
      /** a minute to load is not the file's to answer for */
      [args: [files: ["one"], loadsIn: 60_000], expected: { results: ["one"]; workers: 1; ended: 1 }],
    ]
  >;
}
