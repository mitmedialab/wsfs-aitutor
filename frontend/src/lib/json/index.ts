/**
 * Editing one JSON file two ways at once: as text in Monaco, and as a tree
 * that only offers valid JSON operations. The text is the shared truth; see
 * `json-dual-editing-design.md` and `parse.ts`.
 */
export { default as JsonTree } from "./JsonTree.svelte";
export { dialectOf, type Dialect } from "./parse";
export { settlerFor } from "./settling";
