/**
 * Listeners by event: how the workspace tells its add-ons what happened.
 *
 * SAYING IS SAFE. A listener that throws is reported and the others still
 * hear: nothing an add-on gets wrong can stop the workspace that called it
 * in the middle of an edit, a run or an open. With nobody listening, saying
 * something costs one lookup, which is why the workspace can say everything.
 */
export class Events<EventMap extends Record<string, unknown>> {
  readonly #listeners = new Map<keyof EventMap, Set<(detail: never) => void>>();

  readonly #report: (reason: unknown) => void;

  /** @param report Told of each listener that throws; `console.error` unless given. */
  constructor(
    report: (reason: unknown) => void = (reason) => console.error("An add-on's listener failed", reason),
  ) {
    this.#report = report;
  }

  /** Hear `event` until the function this returns is called. */
  on<Event extends keyof EventMap>(event: Event, listener: (detail: EventMap[Event]) => void): () => void {
    let listeners = this.#listeners.get(event);
    if (listeners === undefined) this.#listeners.set(event, (listeners = new Set()));
    const storedListener = listener as (detail: never) => void;
    listeners.add(storedListener);
    return () => void listeners.delete(storedListener);
  }

  /**
   * Tells everybody hearing `event`, in the order they started, at once
   * (synchronously). Never throws: a listener that does is reported and the
   * rest still hear. Who hears is settled as this starts: a listener added
   * while it runs is not told this time, and one stopped while it runs still
   * is.
   */
  say<Event extends keyof EventMap>(event: Event, detail: EventMap[Event]): void {
    const listeners = this.#listeners.get(event);
    if (listeners === undefined || listeners.size === 0) return;
    for (const listener of [...listeners])
      try {
        (listener as (detail: EventMap[Event]) => void)(detail);
      } catch (reason) {
        this.#report(reason);
      }
  }
}

import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { changeListenersWhileSaying, sayToThreeListeners } from "./events.harness";

declare namespace Events {
  /**
   * Every listener hears, in the order it started listening; one that has
   * stopped hears nothing more; and one that throws is reported without
   * keeping the next from hearing.
   */
  export type Delivery = [
    Expect<Invoke<typeof sayToThreeListeners, [hasThrowingListener: false]>, "=", { values: [1, 10, 20]; reportCount: 0 }>,
    Expect<Invoke<typeof sayToThreeListeners, [hasThrowingListener: true]>, "=", { values: [1, 10, 20]; reportCount: 2 }>,
  ];
  /**
   * Who hears is settled as `say` starts: a listener added by another
   * mid-say first hears the next one, and a listener stopped mid-say still
   * hears this one.
   */
  export type HearersFixedAtStart = Expect<
    Invoke<typeof changeListenersWhileSaying, []>,
    "=",
    ["first 1", "second 1", "first 2", "added 2"]
  >;
}
