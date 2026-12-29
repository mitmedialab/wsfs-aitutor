/**
 * WarmPool — a pool of expensive-to-create, single-use ("throwaway") resources.
 *
 * Policy: keep exactly `max` resources alive at all times. "Alive" counts
 * resources being created, sitting ready, checked out, and being disposed.
 * Any time there's headroom, a replacement starts coming up immediately.
 *
 * A resource is never reused: `release()` disposes it, and once disposal has
 * finished the slot is refilled at once — handing the fresh one to the
 * longest-waiting caller, if any. Waiters are served FIFO. One that broke while
 * it was kept ready is never handed out: another is made once somebody wants it.
 *
 * Each rule is a test at the bottom of this file.
 */

/** Anything the pool can throw away when it is done with it. */
export interface DisposableResource {
  dispose(): void | Promise<void>;
}

export interface WarmPoolOptions<T> {
  /** Build a resource. May be sync or async. */
  create(): Promise<T> | T;
  /** Hard ceiling on concurrently alive resources. Default 2. */
  max?: number;
  /**
   * How many to keep ready (or being made) beyond those leased out, within
   * `max`. Default `max`: every free slot is filled, as before. `1` keeps one
   * spare: as quick to hand out, and half the idle resources when `max` is 2.
   */
  spare?: number;
  /** Make nothing until the first `acquire` or `warm`. Default false: fill up front. */
  lazy?: boolean;
  /** Backoff before retrying after a failed `create`. Default 1000ms. */
  retryDelayMs?: number;
  /** Whether this one can still be handed out. Asked as it would be. Default: always. */
  isUsable?(value: T): boolean;
  /** Told of every failed `create` or `dispose`. Neither stops the pool. */
  onError?(error: unknown, phase: "create" | "dispose"): void;
}

/** A checked-out resource. Release it exactly when done; it is not reused. */

export interface Lease<T> {
  /** The checked-out resource. Do not use it after release(). */
  readonly value: T;
  /** Whether `release` has been called. */
  readonly released: boolean;
  /** Disposes the resource and frees its slot. Idempotent. */
  release(): void;
}

/** How many resources are in each state, and how many callers are waiting. */
export interface WarmPoolStats {
  /** Made and waiting to be leased. */
  ready: number;
  /** Being made. */
  creating: number;
  /** Leased and not yet released. */
  inUse: number;
  /** Released, and not yet finished disposing. */
  disposing: number;
  /** Callers of `acquire` not yet handed one. */
  waiting: number;
  /** `ready + creating + inUse + disposing`: never more than `max`. */
  alive: number;
}

interface Waiter<T> {
  done: boolean;
  resolve(value: T): void;
  reject(error: unknown): void;
}

/**
 * Keeps `max` throwaway resources warm, and leases each out once.
 *
 * @example
 * const kernels = new WarmPool({ create: () => makeKernel(), max: 2 });
 * const output = await kernels.use((kernel) => kernel.run(code));
 */
export class WarmPool<T extends DisposableResource> {
  readonly #create: WarmPoolOptions<T>["create"];
  readonly #max: number;
  readonly #spare: number;
  #started: boolean;
  readonly #retryDelayMs: number;
  readonly #isUsable: NonNullable<WarmPoolOptions<T>["isUsable"]>;
  readonly #onError?: WarmPoolOptions<T>["onError"];

  #ready: T[] = [];
  #waiters: Waiter<T>[] = [];
  #creating = 0;
  #inUse = 0;
  #disposing = 0;

  #closed = false;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #inFlight = new Set<Promise<void>>();

  constructor(options: WarmPoolOptions<T>) {
    this.#create = options.create;
    this.#max = Math.max(1, options.max ?? 2);
    this.#spare = Math.max(0, options.spare ?? this.#max);
    this.#started = !options.lazy;
    this.#retryDelayMs = options.retryDelayMs ?? 1000;
    this.#isUsable = options.isUsable ?? (() => true);
    this.#onError = options.onError;

    this.#pump(); // start filling up front, unless lazy
  }

  /** Start filling, if `lazy` kept it from starting yet: somebody is about to want one. */
  warm(): void {
    this.#started = true;
    this.#pump();
  }

  /** A snapshot of the pool's counts, for tests and diagnostics. */
  get stats(): WarmPoolStats {
    return {
      ready: this.#ready.length,
      creating: this.#creating,
      inUse: this.#inUse,
      disposing: this.#disposing,
      waiting: this.#waiters.length,
      alive: this.#alive,
    };
  }

  get #alive(): number {
    return this.#ready.length + this.#creating + this.#inUse + this.#disposing;
  }

  /**
   * Check out a resource. Resolves immediately if one is ready, otherwise waits
   * (FIFO) for a slot to free up and its replacement to come up.
   *
   * Rejects if the pool is or becomes closed, if `signal` aborts first, or
   * with the factory's error if a `create` fails while this is the
   * longest-waiting caller.
   */
  acquire(signal?: AbortSignal): Promise<Lease<T>> {
    if (this.#closed) return Promise.reject(new Error("WarmPool is closed"));
    if (signal?.aborted) return Promise.reject(abortError(signal));

    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;

      const waiter: Waiter<T> = {
        done: false,
        resolve: (value) => {
          if (waiter.done) return;
          waiter.done = true;
          if (onAbort) signal!.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          if (waiter.done) return;
          waiter.done = true;
          if (onAbort) signal!.removeEventListener("abort", onAbort);
          reject(error);
        },
      };

      if (signal) {
        onAbort = () => {
          const i = this.#waiters.indexOf(waiter);
          if (i >= 0) this.#waiters.splice(i, 1);
          waiter.reject(abortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.#waiters.push(waiter);
      this.#started = true;
      this.#pump();
    }).then((value) => this.#lease(value));
  }

  /** Acquire, run `fn`, and always release — including on throw. */
  async use<R>(
    fn: (value: T) => Promise<R> | R,
    signal?: AbortSignal,
  ): Promise<R> {
    const lease = await this.acquire(signal);
    try {
      return await fn(lease.value);
    } finally {
      lease.release();
    }
  }

  /**
   * Stop refilling, reject pending waiters, and dispose every idle resource.
   * Leases already checked out are the caller's responsibility; releasing them
   * afterwards still disposes them correctly.
   */
  async close(reason?: unknown): Promise<void> {
    // See `WarmPool.ClosedPool`.
    if (this.#closed) return;
    this.#closed = true;

    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }

    const error = reason ?? new Error("WarmPool is closed");
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);

    const idle = this.#ready.splice(0);
    await Promise.allSettled([
      ...idle.map((value) => this.#retire(value)),
      ...this.#inFlight,
    ]);
  }

  // ---------------------------------------------------------------- internals

  /** Hand out what's ready, then refill every free slot. */
  #pump(): void {
    if (this.#closed || !this.#started) return;

    while (this.#ready.length > 0 && this.#waiters.length > 0) {
      const value = this.#ready.shift()!;
      if (!this.#isUsable(value)) {
        void this.#retire(value);
        continue;
      }
      const waiter = this.#waiters.shift()!;
      this.#inUse++;
      waiter.resolve(value);
    }

    // #alive already counts in-flight creations, so this never over-spawns.
    // Wanted: one for each waiter, and `spare` beyond them; never past `max`.
    const wanted = this.#waiters.length + this.#spare - this.#ready.length - this.#creating;
    for (let slots = Math.min(this.#max - this.#alive, wanted); slots > 0; slots--) this.#spawn();
  }

  #spawn(): void {
    this.#creating++;

    const task = (async () => {
      try {
        const value = await this.#create();
        this.#creating--;

        if (this.#closed) {
          await this.#retire(value);
          return;
        }
        this.#ready.push(value);
        this.#pump();
      } catch (error) {
        this.#creating--;
        this.#onError?.(error, "create");

        // See `WarmPool.FactoryFails`.
        this.#waiters.shift()?.reject(error);
        this.#scheduleRetry();
      }
    })();

    this.#inFlight.add(task);
    void task.finally(() => this.#inFlight.delete(task));
  }

  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer !== undefined) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.#pump();
    }, this.#retryDelayMs);
    // Don't hold a Node process open just to keep the pool full.
    (this.#retryTimer as unknown as { unref?(): void }).unref?.();
  }

  async #retire(value: T): Promise<void> {
    this.#disposing++;
    try {
      await value.dispose();
    } catch (error) {
      this.#onError?.(error, "dispose");
    } finally {
      this.#disposing--;
      this.#pump();
    }
  }

  #lease(value: T): Lease<T> {
    let released = false;

    const release = () => {
      if (released) return;
      released = true;
      this.#inUse--;
      void this.#retire(value);
    };

    const lease: Lease<T> = {
      value,
      get released() {
        return released;
      },
      release,
    };

    // Enables `using lease = await pool.acquire()` where supported.
    const dispose = (Symbol as { dispose?: symbol }).dispose;
    if (dispose) Object.defineProperty(lease, dispose, { value: release });

    return lease;
  }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Aborted");
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. The resources are numbered stand-ins:
// see `pool.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  oneSpare,
  brokenWhileReady,
  lazyUntilWanted,
  closeWithALeaseOut,
  factoryFails,
  leaseAndRelease,
  replaceOnlyOnceDisposed,
  waitersInOrder,
} from "./pool.harness";

declare namespace WarmPool {
  /**
   * Warmed up front to `max`. A lease is never reused: releasing it (twice
   * is the same as once) disposes it, and a fresh one is made in its place.
   */
  export type NoReuse = Expect<
    Invoke<typeof leaseAndRelease, []>,
    "=",
    {
      warmStats: { ready: 2; creating: 0; inUse: 0; disposing: 0; waiting: 0; alive: 2 };
      leasedResource: 1;
      released: true;
      log: ["create 1", "create 2", "dispose 1", "create 3"];
      after: { ready: 2; creating: 0; inUse: 0; disposing: 0; waiting: 0; alive: 2 };
    }
  >;

  /**
   * With one spare, one is made up front; leasing it starts the next, so the
   * next caller still finds one ready, and idle there is one, not `max`.
   */
  export type OneSpare = Expect<
    Invoke<typeof oneSpare, []>,
    "=",
    {
      idle: { ready: 1; creating: 0; inUse: 0; disposing: 0; waiting: 0; alive: 1 };
      whileLeased: { ready: 1; creating: 0; inUse: 1; disposing: 0; waiting: 0; alive: 2 };
      afterRelease: { ready: 1; creating: 0; inUse: 0; disposing: 0; waiting: 0; alive: 1 };
      log: ["create 1", "create 2", "dispose 1"];
    }
  >;

  /** One that broke while nobody wanted it is not handed out, and the next one is. */
  export type BrokenWhileReady = Expect<
    Invoke<typeof brokenWhileReady, []>,
    "=",
    { leased: 2; log: ["create 1", "create 2", "dispose 1", "create 3"] }
  >;

  /** A lazy pool makes nothing until it is warmed or asked. */
  export type Lazy = Expect<
    Invoke<typeof lazyUntilWanted, []>,
    "=",
    { before: 0; afterWarm: 1; log: ["create 1"] }
  >;

  /** callers waiting for a resource are served in the order they asked */
  export type FirstComeFirstServed = Expect<
    Invoke<typeof waitersInOrder, []>,
    "=",
    ["first got 1", "second got 2", "third got 3"]
  >;

  /**
   * A resource being disposed still counts against `max`: its replacement is
   * made only once disposal has finished, so there are never more than `max`
   * alive at once.
   */
  export type ReplacementAfterDisposal = Expect<
    Invoke<typeof replaceOnlyOnceDisposed, []>,
    "=",
    {
      duringDisposal: {
        log: ["create 1"];
        stats: { ready: 0; creating: 0; inUse: 0; disposing: 1; waiting: 0; alive: 1 };
      };
      after: ["create 1", "dispose 1", "create 2"];
    }
  >;

  /**
   * A failed `create` is handed to the longest-waiting caller rather than
   * leaving it stranded behind a factory that may keep failing; the pool
   * tries again after `retryDelayMs`.
   */
  export type FactoryFails = Expect<
    Invoke<typeof factoryFails, []>,
    "=",
    {
      outcome: "create 1 failed";
      beforeRetry: ["create 1 failed"];
      log: ["create 1 failed", "create 2"];
      after: { ready: 1; creating: 0; inUse: 0; disposing: 0; waiting: 0; alive: 1 };
    }
  >;

  /**
   * Closing refuses everybody waiting and everybody after. A lease already
   * out is still disposed when released, and nothing is made to replace it.
   */
  export type ClosedPool = Expect<
    Invoke<typeof closeWithALeaseOut, []>,
    "=",
    {
      waiter: "WarmPool is closed";
      afterClose: "WarmPool is closed";
      log: ["create 1", "dispose 1"];
      after: { ready: 0; creating: 0; inUse: 0; disposing: 0; waiting: 0; alive: 0 };
    }
  >;
}
