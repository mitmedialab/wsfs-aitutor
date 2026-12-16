/**
 * Interactive readings: a `.reading` file is its JSON text -- the reading,
 * its exercises, and the student's answers. See `format.ts`.
 */
export { default as ReadingView } from "./ReadingView.svelte";

/** Whether a path is a reading: decided by name, as a deck is. */
export const isReading = (path: string) => path.toLowerCase().endsWith(".reading");
