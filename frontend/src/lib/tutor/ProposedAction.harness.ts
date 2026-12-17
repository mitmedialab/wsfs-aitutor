/**
 * What `ProposedAction.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import type { Part } from "./conversation.svelte";
import type { Changed } from "./tools";

export { press, settled, stateOf, statusOf } from "./ProposedChange.harness";

type ToolPart = Extract<Part, { type: "tool" }>;

/** Two things for the board, offered. */
export const ADD: ToolPart = {
  type: "tool",
  id: "a1",
  name: "add_to_board",
  input: {
    items: [
      { kind: "text", text: "x = 3" },
      { kind: "equation", latex: "y=2x" },
    ],
  },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "lesson.board" } },
};

/** Two changes to a deck of cards, offered. */
export const EDIT: ToolPart = {
  type: "tool",
  id: "a2",
  name: "edit_document",
  input: {
    edits: [
      { op: "set", path: "cards[2].back", value: "Paris" },
      { op: "remove", path: ["cards", 4] },
    ],
    why: "Fixes the capital.",
  },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "deck.cards" } },
};

/** The same changes, made when the tutor asked: the student lets it change their files without asking. */
export const MADE: ToolPart = {
  ...EDIT,
  id: "a3",
  result: { ok: true, text: "Changed.", images: [], data: { status: "applied", path: "deck.cards" } },
};

/** A `make` that keeps each call's tool and path, answering each with `answer`. */
export const recording = (answer: Changed = { ok: true, text: "Done." }) => {
  const calls: unknown[][] = [];
  const make = async (name: string, _input: Record<string, any>, path: string) => (calls.push([name, path]), answer);
  return { make, calls };
};

/** The changes the card lists, a line each. */
export const linesOf = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLElement>('[data-region="proposal-lines"] li')].map((line) => line.textContent);
