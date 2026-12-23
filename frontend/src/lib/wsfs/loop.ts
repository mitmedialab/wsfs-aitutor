/**
 * The sync loop. Cold start, reconnect and recovery are the same path: every
 * disruption re-enters at Initialize.
 *
 *   Initialize(workspace, outbox)   -- adjudicates and snapshots, one server tx
 *   evict applied and rejected; replace confirmed
 *   follow the stream with the token it minted
 *   consume until the stream fails or the watchdog expires
 *   back off, jittered; re-enter
 *
 * Backoff resets only once a stream is ESTABLISHED, not once one is attempted,
 * or a server refusing connections instantly would be retried in a tight loop.
 */
export type Timing = {
  /** No traffic at all for this long means the stream is not really there. */
  watchdogMs: number;
  minBackoffMs: number;
  maxBackoffMs: number;
};

export const DEFAULTS: Timing = {
  watchdogMs: 45_000,
  minBackoffMs: 500,
  maxBackoffMs: 30_000,
};

export type Cycle = {
  /** Runs Initialize, applies its answer, and returns the stream token. */
  reconcile: () => Promise<string>;
  /**
   * Resolves when the stream fails; rejects nothing. Stops reading when
   * `until` aborts, which is how the loop gets the connection back rather
   * than leaving it open for a server that has no reason to close it.
   */
  follow: (token: string, alive: () => void, until: AbortSignal) => Promise<void>;
  onFailure?: (reason: unknown) => void;
};

export type Loop = { stop: () => void; nudge: () => void };

/**
 * Somewhere in the back half of `delay`.
 *
 * EXPORTED because the transport backs off too, and two clients that agree on
 * how long to wait and disagree on how to spread it out are two clients that
 * still arrive together. Everything that retries in this package spreads
 * itself the same way.
 */
export const jitter = (delay: number) => delay / 2 + Math.random() * (delay / 2);

const sleep = (ms: number) => new Promise<void>((wake) => setTimeout(wake, ms));

/**
 * A promise that settles when nothing has reported life for `after`, so a
 * proxy that accepts the connection and then swallows it looks like what it
 * is rather than like a quiet workspace.
 */
export const watchdog = (after: number) => {
  let bark: () => void;
  let timer: ReturnType<typeof setTimeout>;
  const expiry = new Promise<void>((wake) => (bark = wake));
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => bark(), after);
  };
  reset();
  return { expiry, reset, stop: () => clearTimeout(timer) };
};

export const run = (cycle: Cycle, timing: Timing = DEFAULTS): Loop => {
  let stopped = false;
  let backoff = timing.minBackoffMs;
  let wake: (() => void) | undefined;
  let streamController: AbortController | undefined;

  const rest = async () => {
    const wakeup = new Promise<void>((resume) => (wake = resume));
    await Promise.race([sleep(jitter(backoff)), wakeup]);
    wake = undefined;
    backoff = Math.min(backoff * 2, timing.maxBackoffMs);
  };

  const once = async () => {
    const token = await cycle.reconcile();
    if (stopped) return; // stopped mid-reconcile: do not open a stream nobody wants
    const guard = watchdog(timing.watchdogMs);
    streamController = new AbortController();
    backoff = timing.minBackoffMs; // a stream that reconciled is established
    try {
      await Promise.race([
        cycle.follow(token, guard.reset, streamController.signal),
        guard.expiry,
      ]);
    } finally {
      guard.stop();
      // Whichever side of the race won, this stream is over. A watchdog that
      // fires on a proxy holding the connection open is the case that matters:
      // nothing else would ever hand the socket back.
      streamController.abort();
      streamController = undefined;
    }
  };

  void (async () => {
    while (!stopped) {
      try {
        await once();
      } catch (reason) {
        cycle.onFailure?.(reason);
      }
      if (!stopped) await rest();
    }
  })();

  return {
    stop: () => {
      stopped = true;
      streamController?.abort();
      wake?.();
    },
    /**
     * Re-enter at Initialize now.
     *
     * What a tab becoming visible or coming online means -- and what a client
     * means when the server tells it a token it presented was never issued,
     * which says its state is unsound and the only sound answer is to throw
     * it away and start again.
     *
     * Waking the backoff is not enough, and the case that matters is exactly
     * the one it misses: a client whose state has just been called unsound is
     * one whose stream is working, so there is no backoff to wake from. The
     * stream has to be given back for the loop to come round again.
     */
    nudge: () => {
      backoff = timing.minBackoffMs;
      wake?.();
      streamController?.abort();
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { jitterBounds, timeline } from "./loop.harness";

declare namespace jitter {
  /** somewhere in the back half of the delay, and spread across it */
  export type BackHalf = Expect<
    Invoke<typeof jitterBounds, [delay: 1000]>,
    "=",
    { inside: true; spread: true }
  >;
}

declare namespace run {
  /**
   * A server refusing connections is backed off from, doubling to the
   * ceiling, rather than retried in a tight loop -- and every failure is
   * reported.
   */
  export type BacksOff = Expect<
    Invoke<typeof timeline, [scenario: "refusing"]>,
    "=",
    ["reconcile@0", "failed@0", "reconcile@100", "failed@100", "reconcile@300", "failed@300", "reconcile@700", "failed@700", "reconcile@1100", "failed@1100"]
  >;

  /**
   * Backoff resets once a stream is ESTABLISHED: a stream that keeps dropping
   * after reconciling is re-entered at the floor every time.
   */
  export type ResetsOnceEstablished = Expect<
    Invoke<typeof timeline, [scenario: "dropping"]>,
    "=",
    ["reconcile@0", "follow T-1@0", "reconcile@100", "follow T-2@100", "reconcile@200", "follow T-3@200"]
  >;

  /**
   * A proxy that accepts the connection and then swallows it looks like what
   * it is: no traffic for `watchdogMs`, and the stream is taken back -- the
   * one case where nothing else would ever hand the socket back.
   */
  export type Watchdog = Expect<
    Invoke<typeof timeline, [scenario: "swallowed"]>,
    "=",
    ["reconcile@0", "follow T-1@0", "taken back@1000", "reconcile@1100", "follow T-2@1100"]
  >;

  /** heartbeats keep a quiet workspace's stream alive */
  export type Heartbeats = Expect<
    Invoke<typeof timeline, [scenario: "heartbeating"]>,
    "=",
    ["reconcile@0", "follow T-1@0"]
  >;

  /**
   * A nudge -- the tab back in view, or the server saying a token was never
   * issued -- gives the HEALTHY stream back, which waking the backoff alone
   * would miss (there is no backoff to wake from). The loop comes round to
   * Initialize after the floor's rest (100ms here), whatever the ladder had
   * climbed to.
   */
  export type Nudge = Expect<
    Invoke<typeof timeline, [scenario: "nudged"]>,
    "=",
    ["reconcile@0", "follow T-1@0", "taken back@300", "reconcile@400", "follow T-2@400"]
  >;

  /** stopped mid-reconcile: no stream is opened that nobody wants */
  export type StopMidReconcile = Expect<
    Invoke<typeof timeline, [scenario: "stopped mid-reconcile"]>,
    "=",
    ["reconcile@0"]
  >;
}
