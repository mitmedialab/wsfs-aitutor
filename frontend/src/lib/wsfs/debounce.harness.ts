/**
 * What `debounce.ts`'s tests call, on Vitest's fake clock, so a 20-second
 * wait is a line rather than a coffee. Imported by `debounce.ts` as a type
 * only.
 */
import { onTestFinished, vi } from "vitest";
import { MappedDebouncer, type Config, type Options } from "./debounce";

const faked = () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
};

const made = (options?: Options) => {
  const debouncer = new MappedDebouncer<string>(options);
  onTestFinished(() => debouncer.dispose());
  return debouncer;
};

/** `count` enqueues of one key, `every` ms apart, then the clock run out. */
export const burst = (every: number, count: number) => {
  faked();
  const debouncer = made({ idleMs: 100, maxWaitMs: 1_000 });
  const fired: string[] = [];
  const started = Date.now();
  for (let n = 1; n <= count; n += 1) {
    debouncer.enqueue("k", () => void fired.push(`call ${n} at ${Date.now() - started}`));
    vi.advanceTimersByTime(every);
  }
  vi.runAllTimers();
  return { fired, pending: debouncer.size };
};

export const flushes = () => {
  faked();
  const debouncer = made({ idleMs: 100, maxWaitMs: 1_000 });
  const runs: string[] = [];
  debouncer.enqueue("a", () => void runs.push("a"));
  debouncer.enqueue("b", () => void runs.push("b"));
  const size = [debouncer.size];
  debouncer.flush("a");
  size.push(debouncer.size);
  const flushed = [...runs];
  const cleared = debouncer.clear("b");
  size.push(debouncer.size);
  const clearedAgain = debouncer.clear("b");
  vi.runAllTimers();
  return { flushed, cleared, clearedAgain, size, afterTimers: runs };
};

export const reentrant = () => {
  faked();
  const debouncer = made({ idleMs: 100, maxWaitMs: 1_000 });
  let requeued = false;
  debouncer.enqueue("k", () => debouncer.enqueue("k", () => {}));
  debouncer.flush("k");
  requeued = debouncer.has("k");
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
  return { requeued, ranAfterThrow: runs };
};

export const oneThrowsTheRestRun = async () => {
  const debouncer = made();
  const runs: string[] = [];
  const surfaced: string[] = [];
  const caught = (error: unknown) => void surfaced.push((error as Error).message);
  process.on("uncaughtException", caught);
  onTestFinished(() => void process.off("uncaughtException", caught));
  const real = globalThis.queueMicrotask;
  globalThis.queueMicrotask = (task) =>
    real(() => {
      try {
        task();
      } catch (error) {
        caught(error);
      }
    });
  onTestFinished(() => void (globalThis.queueMicrotask = real));
  debouncer.enqueue("a", () => void runs.push("a"));
  debouncer.enqueue("b", () => {
    throw new Error("b broke");
  });
  debouncer.enqueue("c", () => void runs.push("c"));
  debouncer.flushAll();
  await new Promise((done) => setTimeout(done, 0));
  return { ran: runs, surfaced };
};

export const hidden = (how: "pagehide" | "hidden" | "visible", flushWhenHidden: boolean) => {
  const debouncer = made({ idleMs: 10_000, maxWaitMs: 20_000, flushWhenHidden });
  const runs: string[] = [];
  debouncer.enqueue("k", () => void runs.push("saved"));
  if (how === "pagehide") window.dispatchEvent(new Event("pagehide"));
  else {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: how });
    onTestFinished(() => void delete (document as { visibilityState?: string }).visibilityState);
    document.dispatchEvent(new Event("visibilitychange"));
  }
  return runs;
};

export const disposing = () => {
  const runs: string[] = [];
  const dropping = made({ idleMs: 10_000, maxWaitMs: 20_000 });
  dropping.enqueue("k", () => void runs.push("dropped"));
  dropping.dispose();
  const dropped = [...runs];
  const flushing = made({ idleMs: 10_000, maxWaitMs: 20_000 });
  flushing.enqueue("k", () => void runs.push("kept"));
  flushing.dispose({ flush: true });
  const flushed = [...runs];
  window.dispatchEvent(new Event("pagehide"));
  let enqueue = "accepted";
  try {
    dropping.enqueue("k", () => {});
  } catch (error) {
    enqueue = (error as Error).message;
  }
  return { dropped, flushed, afterPagehide: runs.slice(flushed.length), enqueue };
};

export const rejected = (config: Config) => {
  try {
    MappedDebouncer.validateConfig(config);
    return "ok";
  } catch (error) {
    return (error as Error).message;
  }
};

/**
 * Enqueues 50ms apart for 1.5s, the first with the debouncer's own 1s
 * `maxWaitMs` and every later one asking for 200ms: when it fired, measured
 * from the first enqueue.
 */
export const shorterMaxWaitMidBurst = () => {
  faked();
  const debouncer = made({ idleMs: 100, maxWaitMs: 1_000 });
  const started = Date.now();
  const fired: number[] = [];
  const fire = () => void fired.push(Date.now() - started);
  debouncer.enqueue("k", fire);
  for (let n = 0; n < 30; n += 1) {
    vi.advanceTimersByTime(50);
    debouncer.enqueue("k", fire, { maxWaitMs: 200 });
  }
  vi.runAllTimers();
  return fired;
};

/** An `enqueue` override that is fine alone and not beside the debouncer's own. */
export const overrideAgainstItsOwn = () => {
  const debouncer = made({ idleMs: 5_000, maxWaitMs: 20_000 });
  try {
    debouncer.enqueue("k", () => {}, { maxWaitMs: 3_000 });
    return "accepted";
  } catch (error) {
    return (error as Error).message;
  }
};
