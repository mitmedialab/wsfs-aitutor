/**
 * What `pool.ts`'s tests call: a pool of numbered stand-ins whose creation
 * and disposal a test can watch, and, where it matters, hold open. Imported
 * by `pool.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import { WarmPool, type WarmPoolOptions } from "./pool";

/** Lets every promise already settled run its callbacks, and theirs. */
const drained = async () => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

/** One pooled stand-in, numbered in the order it was made. */
type Made_ = { n: number; dispose: () => Promise<void> };

type Made = {
  pool: WarmPool<Made_>;
  /** Everything that happened, in order: `create 1`, `dispose 1`, … */
  log: string[];
};

/**
 * A pool of `max`. `disposing` is what each dispose waits on, so a test can
 * hold one open; `failing` lists the creations (counting from 1) that throw.
 */
const made = ({
  max = 2,
  disposing = async () => {},
  failing = [],
  retryDelayMs = 1_000,
}: {
  max?: number;
  disposing?: (n: number) => Promise<void>;
  failing?: number[];
  retryDelayMs?: number;
} = {}): Made => {
  const log: string[] = [];
  let created = 0;
  const create: WarmPoolOptions<Made_>["create"] = async () => {
    const n = (created += 1);
    if (failing.includes(n)) {
      log.push(`create ${n} failed`);
      throw new Error(`create ${n} failed`);
    }
    log.push(`create ${n}`);
    return {
      n,
      dispose: async () => {
        await disposing(n);
        log.push(`dispose ${n}`);
      },
    };
  };
  const pool = new WarmPool({ create, max, retryDelayMs });
  onTestFinished(() => void pool.close());
  return { pool, log };
};

/** A pool of two, warmed, then one resource leased, used and released. */
export const leasedAndReleased = async () => {
  const { pool, log } = made();
  await drained();
  const warmed = pool.stats;
  const lease = await pool.acquire();
  const leased = lease.value.n;
  lease.release();
  lease.release();
  await drained();
  return { warmed, leased, released: lease.released, log, after: pool.stats };
};

/**
 * A pool of one with three callers waiting: which resource each was handed,
 * in the order they asked.
 */
export const waitersInOrder = async () => {
  const { pool } = made({ max: 1 });
  const handed: string[] = [];
  const asking = ["first", "second", "third"].map((who) =>
    pool.acquire().then((lease) => {
      handed.push(`${who} got ${lease.value.n}`);
      return lease;
    }),
  );
  for (const lease of asking) (await lease).release();
  return handed;
};

/**
 * A pool of one whose one resource is released while its disposal is held
 * open: whether a replacement is made before the disposal finishes.
 */
export const replacedOnlyOnceDisposed = async () => {
  let finish!: () => void;
  const gate = new Promise<void>((done) => (finish = done));
  const { pool, log } = made({ max: 1, disposing: (n) => (n === 1 ? gate : Promise.resolve()) });
  const lease = await pool.acquire();
  lease.release();
  await drained();
  const whileDisposing = { log: [...log], stats: pool.stats };
  finish();
  await drained();
  return { whileDisposing, after: log };
};

/**
 * A caller waiting on a pool whose factory fails: what it is told, and
 * whether the pool tries again after `retryDelayMs`.
 */
export const factoryFails = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { pool, log } = made({ max: 1, failing: [1] });
  const outcome = await Promise.race([
    pool.acquire().then(
      () => "leased",
      (reason: Error) => reason.message,
    ),
    drained().then(() => "still waiting"),
  ]);
  const beforeRetry = [...log];
  await vi.advanceTimersByTimeAsync(1_000);
  await drained();
  return { told: outcome, beforeRetry, log, after: pool.stats };
};

/** A pool closed with one lease out and one caller waiting. */
export const closedWithALeaseOut = async () => {
  const { pool, log } = made({ max: 1 });
  const lease = await pool.acquire();
  const waiting = pool.acquire().then(
    () => "leased",
    (reason: Error) => reason.message,
  );
  await pool.close();
  const waiter = await Promise.race([waiting, drained().then(() => "still waiting")]);
  const afterClose = await pool.acquire().then(
    () => "leased",
    (reason: Error) => reason.message,
  );
  lease.release();
  await drained();
  return { waiter, afterClose, log, after: pool.stats };
};
