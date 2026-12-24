import type { Expand } from "./utils";

type PayloadsConstraint = Record<string | number, any[]>;

/** A listener for each event: its payload, then the instance that fired it. */
export type PayloadsToEvents<T extends PayloadsConstraint, Target> = {
  [k in keyof T]: (...payload: [...T[k], target: Target]) => void;
};

type Unsubscriber = (unsubscribe: () => void) => void;

/**
 * A typed event emitter to extend. `Payloads` maps each event name to the
 * tuple it is fired with; every listener is also handed the instance last.
 * Listeners run synchronously, in the order they subscribed.
 *
 * @example
 * ```ts
 * class Model extends WithEvents<{ save: [path: string] }> {}
 * const model = new Model();
 * const stop = model.subscribe({ save: (path) => console.log(path) });
 * model.fire("save", "main.py");
 * stop();
 * ```
 */
export class WithEvents<Payloads extends PayloadsConstraint> {
  private readonly listeners = new Map<
    keyof Payloads,
    Set<(...payload: any) => void>
  >();

  /**
   * Subscribes to one or more events.
   * Returns an unsubscribe function for unsubscribing all events, with extra properties for unsubscribing individual event keys.
   * @param callbacks
   * @param unsubscriber - A callback that will be provided with the unsubscribe function for unsubscribing all events.
   * (Useful for things like svelte's `onDestroy` or other methods invoked on cleanup)
   * @returns {Function & Record<string, Function>}
   */
  subscribe<T extends Expand<Partial<PayloadsToEvents<Payloads, typeof this>>>>(
    callbacks: T,
    unsubscriber?: Unsubscriber
  ) {
    const unsubscribers = {} as { [key in keyof T]: () => void };

    type Events = PayloadsToEvents<Payloads, typeof this>;
    for (const key in callbacks)
      unsubscribers[key] = this.subscribeKey(
        key,
        callbacks[key] as Events[keyof Events]
      );

    const unsubscribeAll = () => {
      for (const key in callbacks) unsubscribers[key as keyof T]?.();
    };

    unsubscriber?.(unsubscribeAll);

    return Object.assign(unsubscribeAll, unsubscribers);
  }

  /**
   * Fires an event, invoking all registered listeners for that event.
   * The event instance is automatically appended as the last argument to each listener.
   * @param event - The name of the event to fire
   * @param payload - The arguments to pass to the event listeners
   * @example
   * ```ts
   * instance.fire('dataChanged', newValue, oldValue);
   * ```
   */
  fire<Event extends keyof Payloads>(
    event: Event,
    ...payload: Payloads[Event]
  ) {
    this.listeners
      .get(event)
      ?.forEach((callback) => callback(...payload, this));
  }

  /** Remove every listener for every event. */
  clear() {
    this.listeners.forEach((set) => set.clear());
    this.listeners.clear();
  }

  private subscribeKey<K extends keyof Payloads>(
    event: K,
    callback: PayloadsToEvents<Payloads, typeof this>[K]
  ) {
    this.listeners.get(event)?.add(callback) ??
      this.listeners.set(event, new Set([callback]));

    return () => {
      this.listeners.get(event)?.delete(callback);
    };
  }
}
