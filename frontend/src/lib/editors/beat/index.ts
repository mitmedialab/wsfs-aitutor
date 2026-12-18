/**
 * Beats: a `.beat` file is its JSON text, a step sequencer's pattern, edited
 * on a grid and played. See `format.ts`.
 */
export { default as BeatView } from "./BeatView.svelte";

/** Whether a path is a beat: decided by name, as a board is. */
export const isBeat = (path: string) => path.toLowerCase().endsWith(".beat");
