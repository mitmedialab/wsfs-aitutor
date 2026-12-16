/**
 * Whiteboards for wsfs: a `.board` file opens as a tldraw board, with live
 * Desmos graphs and typeset math, shared through the file's room like any
 * other file (`text-records.ts`).
 *
 * Only light things are exported statically. The whiteboard itself (tldraw,
 * React) is loaded by `BoardView` the first time a board opens.
 */
export { default as BoardView } from "./BoardView.svelte";
export { boards, type BoardHandle } from "./registry.svelte";
export {
  setDesmosScript,
  setDesmosAvailable,
  loadDesmos,
  type GraphSpec,
} from "./desmos";
export type { Item as BoardItem, Summary as BoardSummary } from "./operations";

/** Whether a file is a whiteboard. Decided by name: a new, empty file has
 *  no content to decide by. */
export const isBoard = (path: string) => path.toLowerCase().endsWith(".board");
