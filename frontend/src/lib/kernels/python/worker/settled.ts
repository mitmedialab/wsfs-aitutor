/**
 * The outcome of work performed on the other side of the bridge. Errors travel
 * as data so that a thrown exception can never leave a blocked worker waiting.
 */
export type Outcome<T = unknown> =
  { ok: true; value: T } | { ok: false; error: Error };

const asError = (reason: unknown) =>
  reason instanceof Error ? reason : new Error(String(reason));

export const outcomes = {
  capture: <T>(produce: () => T): Outcome<T> => {
    try {
      return { ok: true, value: produce() };
    } catch (reason) {
      return outcomes.failure(reason);
    }
  },

  captureAsync: async <T>(
    produce: () => T | Promise<T>,
  ): Promise<Outcome<T>> => {
    try {
      return { ok: true, value: await produce() };
    } catch (reason) {
      return outcomes.failure(reason);
    }
  },

  failure: (reason: unknown): Outcome<never> => ({
    ok: false,
    error: asError(reason),
  }),

  unwrap: <T>(result: Outcome<T>): T => {
    if (result.ok) return result.value;
    throw result.error;
  },
};
