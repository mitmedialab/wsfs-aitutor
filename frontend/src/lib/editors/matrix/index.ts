/**
 * Linear transformations: a `.matrix` file is its JSON text -- a 2x2 matrix
 * and vectors to watch it act on. See `format.ts`, and `linear.ts` for the
 * mathematics (and the NumPy it is checked against).
 */
export { default as MatrixView } from "./MatrixView.svelte";

/** Whether a path is a transformation: decided by name, as a reading is. */
export const isMatrix = (path: string) => path.toLowerCase().endsWith(".matrix");
