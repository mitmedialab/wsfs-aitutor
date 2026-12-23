/**
 * Editing one JSON file two ways at once: as text in Monaco, and as a tree
 * that only offers valid JSON operations. The text is the shared truth. See
 * `parse.ts` (reading it), `compile.ts` (writing it) and `settle.ts` (two
 * people at once); a format of its own is a `Format` for `JsonDocument`
 * (`document.ts`).
 */
export { default as JsonTree } from "./JsonTree.svelte";
export { dialectOf, type Dialect } from "./dialect";
export { settlerFor } from "./settling";
