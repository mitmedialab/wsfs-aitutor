/**
 * What `debounce.ts`'s tests call, on Vitest's fake clock, so a 20-second
 * wait is a line rather than a coffee. Imported by `debounce.ts` as a type
 * only.
 */
import { onTestFinished, vi } from "vitest";
import { MappedDebouncer, type Config } from "./debounce";

const fakeTimers = () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
};

const makeDebouncer = (options?: Partial<Config>) => {
  const debouncer = new MappedDebouncer<string>(options);
  onTestFinished(() => debouncer.dispose());
  return debouncer;
};

/** `count` enqueues of one key, `every` ms apart, then the clock run out. */
export const burst = (every: number, count: number) => {
  fakeTimers();
  const debouncer = makeDebouncer({ idleMs: 100, maxWaitMs: 1_000 });
  const firedCalls: string[] = [];
  const startTime = Date.now();
  for (let n = 1; n <= count; n += 1) {
    debouncer.enqueue("k", () => void firedCalls.push(`call ${n} at ${Date.now() - startTime}`));
    vi.advanceTimersByTime(every);
  }
  vi.runAllTimers();
  return { firedCalls, pending: debouncer.size };
};

export const flushes = () => {
  fakeTimers();
  const debouncer = makeDebouncer({ idleMs: 100, maxWaitMs: 1_000 });
  const runs: string[] = [];
  debouncer.enqueue("a", () => void runs.push("a"));
  debouncer.enqueue("b", () => void runs.push("b"));
  const size = [debouncer.size];
  debouncer.flush("a");
  size.push(debouncer.size);
  const flushedRuns = [...runs];
  const wasCleared = debouncer.clear("b");
  size.push(debouncer.size);
  const wasClearedAgain = debouncer.clear("b");
  vi.runAllTimers();
  return { flushedRuns, wasCleared, wasClearedAgain, size, afterTimers: runs };
};

export const reentrant = () => {
  fakeTimers();
  const debouncer = makeDebouncer({ idleMs: 100, maxWaitMs: 1_000 });
  let isRequeued = false;
  debouncer.enqueue("k", () => debouncer.enqueue("k", () => {}));
  debouncer.flush("k");
  isRequeued = debouncer.has("k");
  let runs = 0;
  debouncer.enqueue("t", () => {
    runs += 1;
    throw new Error("boom");
  });
  try {
    debouncer.flush("t");
  } catch {
    /* the throw is the caller's */
  }
  vi.runAllTimers();
  return { isRequeued, runsAfterThrow: runs };
};

export const oneThrowsTheRestRun = async () => {
  const debouncer = makeDebouncer();
  const runs: string[] = [];
  const surfacedErrors: string[] = [];
  const recordError = (error: unknown) => void surfacedErrors.push((error as Error).message);
  process.on("uncaughtException", recordError);
  onTestFinished(() => void process.off("uncaughtException", recordError));
  const real = globalThis.queueMicrotask;
  globalThis.queueMicrotask = (task) =>
    real(() => {
      try {
        task();
      } catch (error) {
        recordError(error);
      }
    });
  onTestFinished(() => void (globalThis.queueMicrotask = real));
  debouncer.enqueue("a", () => void runs.push("a"));
  debouncer.enqueue("b", () => {
    throw new Error("b broke");
  });
  debouncer.enqueue("c", () => void runs.push("c"));
  debouncer.flushAll();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { runs, surfacedErrors };
};

export const disposeDebouncers = () => {
  const runs: string[] = [];
  const droppingDebouncer = makeDebouncer({ idleMs: 10_000, maxWaitMs: 20_000 });
  droppingDebouncer.enqueue("k", () => void runs.push("dropped"));
  droppingDebouncer.dispose();
  const droppedRuns = [...runs];
  const flushingDebouncer = makeDebouncer({ idleMs: 10_000, maxWaitMs: 20_000 });
  flushingDebouncer.enqueue("k", () => void runs.push("kept"));
  flushingDebouncer.dispose({ flush: true });
  const flushedRuns = [...runs];
  let enqueue = "accepted";
  try {
    droppingDebouncer.enqueue("k", () => {});
  } catch (error) {
    enqueue = (error as Error).message;
  }
  return { droppedRuns, flushedRuns, enqueue };
};

export const validate = (config: Config) => {
  try {
    MappedDebouncer.validateConfig(config);
    return "ok";
  } catch (error) {
    return (error as Error).message;
  }
};
