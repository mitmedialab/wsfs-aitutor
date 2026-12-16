/**
 * Listeners by event: how the workspace tells its add-ons what happened.
 *
 * SAYING IS SAFE. A listener that throws is reported and the others still
 * hear: nothing an add-on gets wrong can stop the workspace that called it
 * in the middle of an edit, a run or an open. With nobody listening, saying
 * something costs one lookup, which is why the workspace can say everything.
 */
export class Events<Said extends Record<string, unknown>> {
  readonly #listeners = new Map<keyof Said, Set<(detail: never) => void>>();

  readonly #report: (reason: unknown) => void;

  constructor(
    report: (reason: unknown) => void = (reason) => console.error("An add-on's listener failed", reason),
  ) {
    this.#report = report;
  }

  /** Hear `event` until the function this returns is called. */
  on<Event extends keyof Said>(event: Event, listener: (detail: Said[Event]) => void): () => void {
    let held = this.#listeners.get(event);
    if (held === undefined) this.#listeners.set(event, (held = new Set()));
    const added = listener as (detail: never) => void;
    held.add(added);
    return () => void held.delete(added);
  }

  say<Event extends keyof Said>(event: Event, detail: Said[Event]): void {
    const held = this.#listeners.get(event);
    if (held === undefined || held.size === 0) return;
    for (const listener of [...held])
      try {
        (listener as (detail: Said[Event]) => void)(detail);
      } catch (reason) {
        this.#report(reason);
      }
  }
}

import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { heard } from "./events.harness";

declare namespace Events {
  /**
   * Every listener hears, in the order it started listening; one that has
   * stopped hears nothing more; and one that throws is reported without
   * keeping the next from hearing.
   */
  export type Heard = [
    Expect<Invoke<typeof heard, [throwing: false]>, "=", { got: [1, 10, 20]; reported: 0 }>,
    Expect<Invoke<typeof heard, [throwing: true]>, "=", { got: [1, 10, 20]; reported: 2 }>,
  ];
}
