/**
 * A Jupyter notebook as its file's JSON text, edited cell by cell. See
 * `model.ts`.
 */
export { default as NotebookView } from "./NotebookView.svelte";
export type { Run } from "./NotebookView.svelte";

/** Whether a path is a notebook: decided by name, as a board is. */
export const isNotebook = (path: string) =>
  path.toLowerCase().endsWith(".ipynb");
