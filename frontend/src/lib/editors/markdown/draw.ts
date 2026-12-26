/**
 * `render`, in a worker, so that drawing a file never holds up typing in it: a
 * file of 200 KB takes about a second. Every preview on the page has its turn
 * with the one worker.
 *
 * A FILE IS GIVEN UP ON after `LIMIT_MS`. There are files, not large, that no
 * reader of Markdown gets through: a table of 3,000 columns, 20,000 of `_*`.
 * The worker is ended with it, and whoever is next starts another.
 */
import type { Block } from "./render";
import type { Answered } from "./render.worker";

const LIMIT_MS = 20_000;

/** The worker, once it has loaded: over a slow connection that takes a while, and is no fault of the file's. */
let ready: Promise<Worker> | undefined;

const whyOf = ({ message }: ErrorEvent) => new Error(message || "What draws Markdown could not be loaded");

const start = () =>
  new Promise<Worker>((resolve, reject) => {
    const worker = new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = () => resolve(worker);
    worker.onerror = (event) => {
      ready = undefined;
      reject(whyOf(event));
    };
  });

const ask = async (source: string) => {
  const worker = await (ready ??= start());
  return new Promise<Block[]>((resolve, reject) => {
    const giveUp = (why: Error) => {
      clearTimeout(limit);
      worker.terminate();
      ready = undefined;
      reject(why);
    };
    const limit = setTimeout(() => giveUp(new Error("It takes too long to draw")), LIMIT_MS);
    worker.onerror = (event) => giveUp(whyOf(event));
    worker.onmessage = ({ data }: MessageEvent<Answered>) => {
      clearTimeout(limit);
      if ("blocks" in data) resolve(data.blocks);
      else reject(new Error(data.failure));
    };
    worker.postMessage(source);
  });
};

let last: Promise<unknown> = Promise.resolve();

/** `source`, a Markdown file, as its blocks. Rejects when it can't be drawn, or not in time. */
export const draw = (source: string): Promise<Block[]> => {
  const mine = last.then(() => ask(source));
  last = mine.catch(() => undefined);
  return mine;
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { drawnTogether } from "./draw.harness";

declare namespace draw {
  /** What becomes of files drawn at the same time, and how many workers it took. */
  export type Turns = Table<
    typeof drawnTogether,
    [
      [args: [files: ["one", "two"]], expected: { results: ["one", "two"]; workers: 1 }],
      /** the one that never ends doesn't take the next with it */
      [args: [files: ["endless", "two"]], expected: { results: ["It takes too long to draw", "two"]; workers: 2 }],
      /** one that can't be drawn has ended nothing */
      [args: [files: ["broken", "two"]], expected: { results: ["it is broken", "two"]; workers: 1 }],
      /** a minute to load is not the file's to answer for */
      [args: [files: ["one"], loadsIn: 60_000], expected: { results: ["one"]; workers: 1 }],
    ]
  >;
}
