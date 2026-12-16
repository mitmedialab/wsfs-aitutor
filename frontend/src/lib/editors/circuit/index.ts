/**
 * Circuits: a `.circuit` file is its JSON text, a breadboard of DC parts,
 * built by dragging, solved as it is built. See `format.ts` and `solve.ts`.
 */
export { default as CircuitView } from "./CircuitView.svelte";

/** Whether a path is a circuit: decided by name, as a board is. */
export const isCircuit = (path: string) => path.toLowerCase().endsWith(".circuit");
