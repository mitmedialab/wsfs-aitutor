/**
 * What `pool.ts`'s tests call: a pool of numbered stand-ins whose creation
 * and disposal a test can watch, and, where it matters, hold open. Imported
 * by `pool.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import { WarmPool, type WarmPoolOptions } from "./pool";

/** Lets every promise already settled run its callbacks, and theirs. */
const drain = async () => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

/** One pooled stand-in, numbered in the order it was made. */
type StandIn = { n: number; dispose: () => Promise<void> };

type TestPool = {
  pool: WarmPool<StandIn>;
  /** Everything that happened, in order: `create 1`, `dispose 1`, … */
  log: string[];
};

/**
 * A pool of `max`. `waitToDispose` is what each dispose waits on, so a test can
 * hold one open; `failingCreations` lists the creations (counting from 1) that throw.
 */
const createPool = ({
  max = 2,
  waitToDispose = async () => {},
  failingCreations = [],
  retryDelayMs = 1_000,
  spare,
  lazy,
  isUsable,
}: {
  isUsable?: (value: StandIn) => boolean;
  spare?: number;
  lazy?: boolean;
  max?: number;
  waitToDispose?: (n: number) => Promise<void>;
  failingCreations?: number[];
  retryDelayMs?: number;
} = {}): TestPool => {
  const log: string[] = [];
  let createCount = 0;
  const create: WarmPoolOptions<StandIn>["create"] = async () => {
    const n = (createCount += 1);
    if (failingCreations.includes(n)) {
      log.push(`create ${n} failed`);
      throw new Error(`create ${n} failed`);
    }
    log.push(`create ${n}`);
    return {
      n,
      dispose: async () => {
        await waitToDispose(n);
        log.push(`dispose ${n}`);
      },
    };
  };
  const pool = new WarmPool({ create, max, retryDelayMs, spare, lazy, isUsable });
  onTestFinished(() => void pool.close());
  return { pool, log };
};

/** The first one breaks while it is kept ready. Which one is handed out, and what was made. */
export const brokenWhileReady = async () => {
  const { pool, log } = createPool({ spare: 1, isUsable: ({ n }) => n !== 1 });
  await drain();
  const lease = await pool.acquire();
  await drain();
  return { leased: lease.value.n, log };
};

/** A pool of two, warmed, then one resource leased, used and released. */
export const leaseAndRelease = async () => {
  const { pool, log } = createPool();
  await drain();
  const warmStats = pool.stats;
  const lease = await pool.acquire();
  const leasedResource = lease.value.n;
  lease.release();
  lease.release();
  await drain();
  return { warmStats, leasedResource, released: lease.released, log, after: pool.stats };
};

/**
 * A pool of one with three callers waiting: which resource each was handed,
 * in the order they asked.
 */
export const waitersInOrder = async () => {
  const { pool } = createPool({ max: 1 });
  const handouts: string[] = [];
  const requests = ["first", "second", "third"].map((who) =>
    pool.acquire().then((lease) => {
      handouts.push(`${who} got ${lease.value.n}`);
      return lease;
    }),
  );
  for (const lease of requests) (await lease).release();
  return handouts;
};

/**
 * A pool of one whose one resource is released while its disposal is held
 * open: whether a replacement is made before the disposal finishes.
 */
export const replaceOnlyOnceDisposed = async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  const { pool, log } = createPool({ max: 1, waitToDispose: (n) => (n === 1 ? gate : Promise.resolve()) });
  const lease = await pool.acquire();
  lease.release();
  await drain();
  const duringDisposal = { log: [...log], stats: pool.stats };
  finish();
  await drain();
  return { duringDisposal, after: log };
};

/**
 * A caller waiting on a pool whose factory fails: what it is told, and
 * whether the pool tries again after `retryDelayMs`.
 */
export const factoryFails = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { pool, log } = createPool({ max: 1, failingCreations: [1] });
  const outcome = await Promise.race([
    pool.acquire().then(
      () => "leased",
      (reason: Error) => reason.message,
    ),
    drain().then(() => "still waiting"),
  ]);
  const beforeRetry = [...log];
  await vi.advanceTimersByTimeAsync(1_000);
  await drain();
  return { outcome, beforeRetry, log, after: pool.stats };
};

/** A pool closed with one lease out and one caller waiting. */
export const closeWithALeaseOut = async () => {
  const { pool, log } = createPool({ max: 1 });
  const lease = await pool.acquire();
  const pendingAcquire = pool.acquire().then(
    () => "leased",
    (reason: Error) => reason.message,
  );
  await pool.close();
  const waiter = await Promise.race([pendingAcquire, drain().then(() => "still waiting")]);
  const afterClose = await pool.acquire().then(
    () => "leased",
    (reason: Error) => reason.message,
  );
  lease.release();
  await drain();
  return { waiter, afterClose, log, after: pool.stats };
};

/** A pool of two with one spare: idle, while one is leased, and after it is released. */
export const oneSpare = async () => {
  const { pool, log } = createPool({ spare: 1 });
  await drain();
  const idle = pool.stats;
  const lease = await pool.acquire();
  await drain();
  const whileLeased = pool.stats;
  lease.release();
  await drain();
  return { idle, whileLeased, afterRelease: pool.stats, log };
};

/** A lazy pool of two with one spare, before and after it is warmed. */
export const lazyUntilWanted = async () => {
  const { pool, log } = createPool({ spare: 1, lazy: true });
  await drain();
  const before = pool.stats.alive;
  pool.warm();
  await drain();
  return { before, afterWarm: pool.stats.alive, log };
};
