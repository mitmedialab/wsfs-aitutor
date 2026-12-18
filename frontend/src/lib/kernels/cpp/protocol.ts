/**
 * What the page and the run worker agree on.
 *
 * A VALUE, NOT A TYPE, which is why it is not in `run.worker.ts`: importing a
 * worker's module from the page runs it on the page, and its message handler
 * then answers every `postMessage` that anything else sends to the window.
 */

/** `Atomics` words in `control`. */
export const STDIN = { state: 0, length: 1, WAITING: 0, ANSWERED: 1 } as const;
