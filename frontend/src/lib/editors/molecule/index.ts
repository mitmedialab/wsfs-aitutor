/**
 * Molecules: a `.molecule` file is its JSON text, a molecular model kit's
 * atoms and bonds, built on a canvas and checked as chemistry. See `format.ts`.
 */
export { default as MoleculeView } from "./MoleculeView.svelte";

/** Whether a path is a molecule: decided by name, as a board is. */
export const isMolecule = (path: string) => path.toLowerCase().endsWith(".molecule");
