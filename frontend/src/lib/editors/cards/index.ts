/**
 * Flashcard decks: a `.cards` file is its JSON text, edited as cards and
 * studied. See `format.ts`.
 */
export { default as CardsView } from "./CardsView.svelte";

/** Whether a path is a deck: decided by name, as a board is. */
export const isDeck = (path: string) => path.toLowerCase().endsWith(".cards");
